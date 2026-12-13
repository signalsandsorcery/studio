/**
 * S-639 B7 (D-499 headless parity): `track_alternatives` and `scene_set_collapsed` on a project of the engine core.
 * `CORE_TOOL_HANDLERS` (core-tool-handlers.ts) takes these; the registry runs them instead of the legacy handlers when
 * a core project is open (tool-core-classification.ts routes them). A legacy-engine project never reaches this module.
 *
 *   - `track_alternatives`: the same actions, inputs, rules and envelopes as the legacy tool, over the document's alt
 *     groups (services/core-alt-groups.ts: the typed `altGroupId` / `altOrder` pair on each member, S-674 part A; one
 *     `track.setAltGroup` batch per edit, one undo step; never the music DB, D-488). Selectors resolve through findTrackBySelector (the document on core).
 *     S-733: the core rotates the groups (ADR 0003 amendment S-674 part B), so pins and the rotation state are the
 *     core's (core-alt-rotation.ts): `pin` / `unpin` send `altGroups.setPinned` (session-only, not an undo step), and
 *     `status` reads `altGroups.getState` per scene: the unit sounding now (`activeDbId` / `activeOrder`), the pin and
 *     why the rotor is held (`held`: `loopRange` / `solo` on deck A's scene, `pin`). v1's in-memory pin store
 *     (alt-track-playback-service) is never read or written here.
 *   - `scene_set_collapsed`: the legacy tool is a no-op that stores nothing (an old-DAW bridge relic); the core handler
 *     answers the same words and writes nothing.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { AltGroupError, type AltUnitInput } from '../../services/alt-track-group-service';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreTrack } from '../../services/core-document';
import type { CoreWriteFailure } from '../../services/core-intents';
import {
  CoreAltLimitError,
  commitCoreAltPlan,
  coreAltGroupsForScene,
  coreAltMembership,
  coreSceneById,
  coreSceneOfTrack,
  isCoreAltEligible,
  planCoreAltGroup,
  planCoreAltRemoval,
  type CoreAltCommit,
} from '../../services/core-alt-groups';
import { coreActiveDbId, coreActiveOrder, coreAltFailureRemediation, readCoreAltGroups, setCoreAltGroupPinned, type CoreAltRotationFailure } from '../../services/core-alt-rotation';
import type { CoreAltGroupState } from '../../../audio-engine/engine-mixins/scene-project-midi';
import { findTrackBySelector } from '../lib/prerequisites';
import { coreFailureResult } from '../lib/core-tool-result';

export type CoreAltToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const ACTION = 'track_alternatives';
const NOT_LOADED = 'The project document is not loaded yet.';

function notLoaded(): OperationResult {
  return {
    success: false,
    action: ACTION,
    message: NOT_LOADED,
    error: 'project_not_loaded',
    remediation: mkRemediation('no_project_bound', { reason: NOT_LOADED, fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
  };
}

/** A refused core rotation call (`altGroups.*`), in the core's words. */
function engineFailure(f: CoreAltRotationFailure): OperationResult {
  const remediation = coreAltFailureRemediation(f);
  return {
    success: false,
    action: ACTION,
    message: f.error,
    // a typed refusal of the core (permanent) vs. an engine that did not answer
    error: remediation.retryable === false && remediation.category !== 'engine_unreachable' ? 'engine_refused' : 'engine_error',
    ...(f.errorCode ? { changes: { coreErrorCode: f.errorCode } } : {}),
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

/** The legacy envelope of an AltGroupError (track-alternatives-tools.ts `altGroupFailure`). */
function altGroupFailure(error: AltGroupError): OperationResult {
  const category = error.code === 'TRACK_NOT_FOUND' ? 'track_not_found' : 'unsupported_value';
  const remediation = mkRemediation(category, { reason: error.message });
  return { success: false, action: ACTION, message: error.message, error: error.code, remediation, suggestion: remediationToSuggestion(remediation) };
}

function unsupported(message: string, reason: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason });
  return { success: false, action: ACTION, message, remediation, suggestion: remediationToSuggestion(remediation) };
}

/** A commit's refusal as an envelope (null: committed). */
function commitFailure<P>(c: CoreAltCommit<P>): OperationResult | null {
  if (c.ok) return null;
  if ('notLoaded' in c) return notLoaded();
  return coreFailureResult(ACTION, c.failure as CoreWriteFailure, 'track');
}

interface Member {
  trackId: string;
  trackName: string;
  sceneId: string | null;
}

/** A selector to a groupable track of the document, or the legacy refusal. */
async function resolveMember(selector: string): Promise<Member | { errorResult: OperationResult }> {
  const check = await findTrackBySelector(selector, ACTION);
  if (!check.ok) return { errorResult: check.errorResult };
  const doc = activeCoreDocument()?.doc;
  if (!doc) return { errorResult: notLoaded() };
  const place = findCoreTrack(doc.project, check.trackId);
  if (!place || !isCoreAltEligible(place.track)) {
    const remediation = mkRemediation('track_not_found', {
      reason: `'${check.trackName}' has no generator-track DB row — only synth/generator tracks can be grouped as alternatives`,
    });
    return {
      errorResult: { success: false, action: ACTION, message: `'${check.trackName}' cannot join an alternatives group`, remediation, suggestion: remediationToSuggestion(remediation) },
    };
  }
  return { trackId: check.trackId, trackName: check.trackName, sceneId: place.scene.id };
}

async function groupAction(params: Record<string, unknown>): Promise<OperationResult> {
  const selectors = params.tracks as string[] | undefined;
  const unitSelectors = params.units as string[][] | undefined;
  if (Array.isArray(selectors) && Array.isArray(unitSelectors)) {
    const r = unsupported('tracks and units are mutually exclusive', 'Pass tracks=[...] OR units=[[...],[...]] — not both');
    return r;
  }
  const usingUnits = Array.isArray(unitSelectors);
  if (usingUnits) {
    const shapeOk = unitSelectors.length >= 2 && unitSelectors.every((u) => Array.isArray(u) && u.length >= 1 && u.every((sel) => typeof sel === 'string'));
    if (!shapeOk) {
      return unsupported(
        'Provide at least 2 units to group as alternatives',
        'action=group with units needs ≥2 inner arrays, each with ≥1 track selector (an inner array = one unit that plays together)'
      );
    }
  } else if (!Array.isArray(selectors) || selectors.length < 2) {
    return unsupported('Provide at least 2 tracks to group as alternatives', 'action=group needs tracks=[...] with at least 2 track selectors');
  }

  const members: Member[] = [];
  const shape: AltUnitInput[] = [];
  if (usingUnits) {
    for (const unit of unitSelectors) {
      const ids: string[] = [];
      for (const selector of unit) {
        const m = await resolveMember(selector);
        if ('errorResult' in m) return m.errorResult;
        members.push(m);
        ids.push(m.trackId);
      }
      shape.push(ids);
    }
  } else {
    for (const selector of selectors as string[]) {
      const m = await resolveMember(selector);
      if ('errorResult' in m) return m.errorResult;
      members.push(m);
      shape.push(m.trackId);
    }
  }
  const sceneIds = new Set(members.map((m) => m.sceneId));
  const sceneId = members[0].sceneId;
  if (sceneIds.size !== 1 || !sceneId) {
    return unsupported('Tracks span multiple scenes', 'Alternatives must all live in ONE scene — the tracks span scenes');
  }

  const c = await commitCoreAltPlan((doc) => {
    const scene = coreSceneById(doc.project, sceneId);
    if (!scene) throw new AltGroupError('TRACK_NOT_FOUND', `Track "${members[0].trackId}" not found in this scene — alternatives must all live in one scene`);
    return planCoreAltGroup(scene, shape);
  });
  const refused = commitFailure(c);
  if (refused || !c.ok) return refused ?? notLoaded();
  const groupId = c.plan.groupId;
  return {
    success: true,
    action: ACTION,
    message: `Grouped ${members.map((m) => `'${m.trackName}'`).join(' + ')} as alternatives (round-robin, one per loop)`,
    changes: {
      groupId,
      members: members.map((m) => ({ trackId: m.trackId, trackName: m.trackName, dbId: m.trackId })),
      ...(c.seq !== null ? { coreSeq: c.seq } : {}),
    },
    events: [makeDomainEvent('track:alt-group-changed', { groupId, memberDbIds: members.map((m) => m.trackId), change: 'grouped' })],
    nextSteps: [
      {
        description: 'Pin the group while tweaking one member',
        cli: `sas run track_alternatives -p action=pin -p track=${JSON.stringify(members[0].trackName)}`,
        mcp: { tool: 'track_alternatives', args: { action: 'pin', track: members[0].trackName } },
        priority: 'secondary',
      },
    ],
  };
}

async function memberAction(action: 'ungroup' | 'pin' | 'unpin', params: Record<string, unknown>): Promise<OperationResult> {
  const selector = params.track as string | undefined;
  if (!selector) return unsupported(`Provide the member track for ${action}`, `action=${action} needs track=<selector>`);
  const check = await findTrackBySelector(selector, ACTION);
  if (!check.ok) return check.errorResult;
  const held = activeCoreDocument();
  if (!held) return notLoaded();
  const place = findCoreTrack(held.doc.project, check.trackId);
  const membership = place ? coreAltMembership(place.track) : null;
  const notGrouped = `'${check.trackName}' is not in an alternatives group`;
  if (!place || !isCoreAltEligible(place.track) || (action !== 'ungroup' && !membership)) return unsupported(notGrouped, notGrouped);
  const sceneId = place.scene.id;

  if (action === 'ungroup') {
    const scope = params.scope === 'unit' ? 'unit' : 'track';
    const c = await commitCoreAltPlan((doc) => {
      const scene = coreSceneOfTrack(doc.project, check.trackId);
      if (!scene) throw new AltGroupError('TRACK_NOT_FOUND', `Track "${check.trackId}" not found`);
      return planCoreAltRemoval(scene, check.trackId, scope === 'unit');
    });
    const refused = commitFailure(c);
    if (refused || !c.ok) return refused ?? notLoaded();
    const result = c.plan;
    if (!result.removed) {
      return { success: true, action: ACTION, message: `'${check.trackName}' was not grouped — nothing to do`, changes: { trackName: check.trackName } };
    }
    return {
      success: true,
      action: ACTION,
      message: result.dissolvedGroupId
        ? `'${check.trackName}' removed — group dissolved (a single unit is not a group)`
        : scope === 'unit'
          ? `'${check.trackName}' and its unit removed from the alternatives group`
          : `'${check.trackName}' removed from its alternatives group`,
      changes: { trackName: check.trackName, dissolved: result.dissolvedGroupId !== null, ...(c.seq !== null ? { coreSeq: c.seq } : {}) },
      events: [makeDomainEvent('track:alt-group-changed', { groupId: result.groupId ?? '', memberDbIds: result.cleared.map((m) => m.dbId), change: 'ungrouped' })],
    };
  }

  const pinned = action === 'pin';
  const groupId = (membership as NonNullable<typeof membership>).groupId;
  const r = await setCoreAltGroupPinned(sceneId, groupId, pinned);
  if (!r.ok) return engineFailure(r);
  return {
    success: true,
    action: ACTION,
    // the legacy words: the core's rotor holds while pinned (and while a solo or a loop window holds deck A)
    message: pinned
      ? `Pinned '${check.trackName}''s group — rotation holds the current member (unpin or stop soloing to resume)`
      : `Unpinned '${check.trackName}''s group — rotation resumes next loop`,
    changes: { groupId, pinned },
    events: [makeDomainEvent('track:alt-group-pin-changed', { groupId, pinned })],
  };
}

/** One group of `status`: the document's members, the core's unit, pin and hold (none when the core did not answer). */
function statusGroup(g: ReturnType<typeof coreAltGroupsForScene>[number], live: CoreAltGroupState | undefined): Record<string, unknown> {
  const activeDbId = live ? coreActiveDbId(live) : null;
  const eligible = new Map((live?.members ?? []).map((m) => [m.trackId, m.eligible]));
  return {
    groupId: g.groupId,
    pinned: live?.pinned === true,
    activeDbId,
    // The order of the active member identifies the audible UNIT (members sharing an order sound together).
    // A pool of one has no rotor (`current` null) but its unit always plays (v1 parity): coreActiveOrder names it.
    activeOrder: live && activeDbId !== null ? coreActiveOrder(live) : null,
    // S-733 (additive): why the core's rotor does not advance (deck A's loop window or a solo, or the pin), else null.
    held: live?.held ?? null,
    units: live?.units ?? [],
    members: g.members.map((m) => ({
      dbId: m.dbId,
      trackId: m.engineTrackId,
      name: m.displayName,
      order: m.order,
      userMuted: m.dbMuted,
      ...(eligible.has(m.dbId) ? { eligible: eligible.get(m.dbId) } : {}),
    })),
  };
}

async function statusAction(): Promise<OperationResult> {
  const held = activeCoreDocument();
  if (!held) return notLoaded();
  // The legacy list is the project's `scene_type = 'scene'` rows: transitions and deck clones are not listed.
  const listed = coreScenes(held.doc.project)
    .map((p) => p.scene)
    .filter((s) => s.kind.type !== 'transition' && s.meta['app.sasDeckClone'] === undefined)
    .map((scene) => ({ scene, groups: coreAltGroupsForScene(scene) }))
    .filter((x) => x.groups.length > 0);
  const withGroups: Array<Record<string, unknown>> = [];
  for (const { scene, groups } of listed) {
    // S-733: the core's live rotation of this scene (one read per scene with groups).
    const r = await readCoreAltGroups(scene.id);
    const live = new Map(r.ok ? r.state.groups.map((g) => [g.groupId, g]) : []);
    withGroups.push({
      sceneId: scene.id,
      groups: groups.map((g) => statusGroup(g, live.get(g.groupId))),
      ...(r.ok ? {} : { rotationUnavailable: { error: r.error, ...(r.errorCode ? { coreErrorCode: r.errorCode } : {}) } }),
    });
  }
  const groupCount = withGroups.reduce((n, s) => n + (s.groups as unknown[]).length, 0);
  return {
    success: true,
    action: ACTION,
    message: withGroups.length === 0 ? 'No alternatives groups in this project' : `${groupCount} alternatives group(s) across ${withGroups.length} scene(s)`,
    changes: { scenes: withGroups },
  };
}

const trackAlternatives: CoreAltToolHandler = async (params) => {
  if (!activeCoreDocument()) return notLoaded();
  const action = params.action;
  try {
    if (action === 'group') return await groupAction(params);
    if (action === 'ungroup' || action === 'pin' || action === 'unpin') return await memberAction(action, params);
    // The legacy tool answers status for any other action (its schema's enum is the only gate).
    return await statusAction();
  } catch (error: unknown) {
    if (error instanceof AltGroupError) return altGroupFailure(error);
    if (error instanceof CoreAltLimitError) {
      const remediation = mkRemediation('unsupported_value', { reason: error.message });
      return { success: false, action: ACTION, message: error.message, error: error.code, remediation, suggestion: remediationToSuggestion(remediation) };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return { success: false, action: ACTION, message: 'Alt-group operation failed', error: msg };
  }
};

/** The legacy reply (scene-operations.ts `scene_set_collapsed`): a no-op that stores nothing, on either engine. */
const sceneSetCollapsed: CoreAltToolHandler = async (params) => {
  const collapsedState = (params.collapsed as number) ?? 0;
  const stateNames = ['open', 'small', 'closed'];
  return {
    success: true,
    action: 'scene_set_collapsed',
    message: `Scene collapse state set to ${stateNames[collapsedState] || 'open'} (no-op for Tracktion)`,
    changes: { collapsed: collapsedState },
  };
};

export const CORE_ALT_TRACK_TOOL_HANDLERS: Readonly<Record<string, CoreAltToolHandler>> = {
  track_alternatives: trackAlternatives,
  scene_set_collapsed: sceneSetCollapsed,
};
