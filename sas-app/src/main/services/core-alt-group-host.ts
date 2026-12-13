/**
 * S-639 B7 (D-499 headless parity): the panels' alt-group PIN host methods on a project of the engine core
 * (plugin-host-mixins/alt-tracks.ts is the legacy body; it never runs here). `pluginHost:invoke` routes these
 * (plugin-host-core-classification.ts `route`). S-733: `setAltGroupPinned(groupId, pinned)` / `getAltGroupPinStates()`
 * are the core's own pins (`altGroups.setPinned` / `altGroups.getState`, core-alt-rotation.ts: session-only, not an
 * undo step); v1's in-memory store (alt-track-playback-service) is the legacy engine's only. A pin names a group the document
 * holds in the active scene (core-alt-groups.ts, the typed `altGroupId` / `altOrder` pair). Never the music DB.
 *
 * S-740 (mgmt's Q6 ruling on #73, after S-726): `groupTrackAlternatives(units)` / `removeTrackAlternative(trackId,
 * {unit})` are served on core too. The core rotates a group live (S-674 part B) and every render bakes one unit of it
 * (S-726: `render::select`'s exclusion; the app's export list subtracts the same bake, core-scene-export.ts), so a
 * panel's groups (the drum fills) no longer sound all at once anywhere. The rules are the legacy mixin's
 * (plugin-host-mixins/alt-tracks.ts): an active scene, every member owned by the calling panel, the legacy
 * AltGroupError words as VALIDATION_ERROR; the writes are core-alt-groups.ts's typed `track.setAltGroup` batch (one undo
 * step) under the panel's write context. Nothing is muted by the app: the core's rotor decides what sounds.
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';
import { getCurrentCoreProject } from './core-project-state';
import { activeCoreDocument } from './core-document-runtime';
import { corePinStates, readCoreAltGroups, setCoreAltGroupPinned } from './core-alt-rotation';
import { coreHostingKit as kit, type CoreHostingCall, type CoreHostingHandler } from './core-plugin-hosting';
import { AltGroupError, type AltUnitInput } from './alt-track-group-service';
import { CoreAltLimitError, commitCoreAltPlan, coreAltGroupsForScene, coreSceneById, coreSceneOfTrack, planCoreAltGroup, planCoreAltRemoval, type CoreAltCommit } from './core-alt-groups';

function activeScene(call: CoreHostingCall): string {
  if (!call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before creating tracks.', { pluginId: call.pluginId });
  }
  return call.activeSceneId;
}

const setAltGroupPinned: CoreHostingHandler = async (call, args) => {
  const [groupId, pinned] = args;
  const sceneId = activeScene(call);
  const held = activeCoreDocument();
  const projectId = getCurrentCoreProject()?.id;
  if (!held || !projectId) throw new PluginError('ENGINE_ERROR', 'setAltGroupPinned requires a bound project');
  const scene = coreSceneById(held.doc.project, sceneId);
  if (!scene || !coreAltGroupsForScene(scene).some((g) => g.groupId === groupId)) {
    throw new PluginError('VALIDATION_ERROR', `setAltGroupPinned: no alt group "${String(groupId)}" in the active scene`);
  }
  // S-733: the core's pin (its rotor's ROTOR_PIN), never v1's in-memory store.
  const r = await setCoreAltGroupPinned(sceneId, groupId as string, Boolean(pinned));
  if (!r.ok) {
    const code = r.errorCode === 'ALT_GROUP_NOT_FOUND' || r.errorCode === 'SCENE_NOT_FOUND' ? 'VALIDATION_ERROR' : 'ENGINE_ERROR';
    throw new PluginError(code, `setAltGroupPinned: ${r.error}`, { pluginId: call.pluginId });
  }
};

/**
 * S-733: the active scene's pins as the core holds them (`altGroups.getState`). A panel reads this on mount, so a core
 * that cannot answer (no playback device, a scene it does not know) reads as no pins, as v1's empty store does.
 */
const getAltGroupPinStates: CoreHostingHandler = async (call) => {
  const sceneId = call.activeSceneId;
  const projectId = getCurrentCoreProject()?.id;
  if (!sceneId || !projectId) return {};
  const r = await readCoreAltGroups(sceneId);
  if (!r.ok) {
    console.warn(`[CoreAltGroupHost] altGroups.getState failed (no pins reported): ${r.errorCode ?? ''} ${r.error}`);
    return {};
  }
  return corePinStates(r.state);
};

/** The legacy mixin's `toPluginError`: a rule's refusal (and the core's limits, in words) as VALIDATION_ERROR. */
function ruleError(error: unknown): never {
  if (error instanceof AltGroupError || error instanceof CoreAltLimitError) {
    throw new PluginError('VALIDATION_ERROR', error.message, { code: error.code });
  }
  throw error;
}

/** A refused commit as the legacy host's errors (nothing was written). */
function commitError<P>(method: string, c: CoreAltCommit<P>): void {
  if (c.ok) return;
  if ('notLoaded' in c) throw new PluginError('ENGINE_ERROR', `${method} requires a bound project`);
  throw kit.coreFailure(`${method}: the new engine refused the group change`, c.failure);
}

/**
 * S-740: the legacy `groupTrackAlternatives(members)` on core: `members` are track ids or unit arrays of them (a drum
 * fill is one unit of several tracks), all owned by the calling panel and in the active scene; ≥2 track ids. An
 * existing group of theirs is extended (the members keep their orders, new units append). ONE `track.setAltGroup` batch.
 */
const groupTrackAlternatives: CoreHostingHandler = async (call, args) => {
  const [members] = args;
  const sceneId = activeScene(call);
  if (!Array.isArray(members) || members.length === 0) {
    throw new PluginError('VALIDATION_ERROR', 'groupTrackAlternatives needs engine track ids (strings or unit arrays)');
  }
  const flat: string[] = [];
  const shape: AltUnitInput[] = [];
  for (const member of members as unknown[]) {
    if (typeof member === 'string') {
      flat.push(member);
      shape.push(member);
    } else if (Array.isArray(member) && member.every((id) => typeof id === 'string')) {
      flat.push(...(member as string[]));
      shape.push([...(member as string[])]);
    } else {
      throw new PluginError('VALIDATION_ERROR', 'groupTrackAlternatives members must be engine track ids or arrays of them');
    }
  }
  if (flat.length < 2) throw new PluginError('VALIDATION_ERROR', 'groupTrackAlternatives needs at least 2 engine track ids');
  for (const id of flat) kit.ownedTrack(call, id);
  await kit.hostingWrite(call, 'groupTrackAlternatives', args, async (): Promise<void> => {
    let c: CoreAltCommit<{ groupId: string; writes: ReturnType<typeof planCoreAltGroup>['writes'] }>;
    try {
      c = await commitCoreAltPlan((doc) => {
        const scene = coreSceneById(doc.project, sceneId);
        if (!scene) throw new AltGroupError('TRACK_NOT_FOUND', `Track "${flat[0]}" not found in this scene — alternatives must all live in one scene`);
        return planCoreAltGroup(scene, shape);
      });
    } catch (error: unknown) {
      ruleError(error);
    }
    commitError('groupTrackAlternatives', c);
  });
};

/**
 * S-740: the legacy `removeTrackAlternative(trackId, {unit})` on core: the owned track (or, with `unit: true`, its whole
 * unit) leaves its group; one distinct order left dissolves it. A track in no group is the legacy no-op.
 */
const removeTrackAlternative: CoreHostingHandler = async (call, args) => {
  const [trackId, options] = args;
  // Legacy parity (plugin-host-mixins/alt-tracks.ts removeTrackAlternative: assertOwned, then assertActiveScene): the
  // track's own scene is planned on, but an active scene is still required, as on the legacy engine (mgmt LOW 1 on #81).
  kit.ownedTrack(call, trackId);
  activeScene(call);
  const unit = typeof options === 'object' && options !== null && (options as { unit?: unknown }).unit === true;
  await kit.hostingWrite(call, 'removeTrackAlternative', args, async (): Promise<void> => {
    let c: CoreAltCommit<ReturnType<typeof planCoreAltRemoval>>;
    try {
      c = await commitCoreAltPlan((doc) => {
        const scene = coreSceneOfTrack(doc.project, trackId as string);
        if (!scene) throw new AltGroupError('TRACK_NOT_FOUND', `Track "${String(trackId)}" not found`);
        return planCoreAltRemoval(scene, trackId as string, unit);
      });
    } catch (error: unknown) {
      ruleError(error);
    }
    commitError('removeTrackAlternative', c);
  });
};

export const CORE_ALT_GROUP_HOST_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  setAltGroupPinned,
  getAltGroupPinStates,
  groupTrackAlternatives,
  removeTrackAlternative,
};
