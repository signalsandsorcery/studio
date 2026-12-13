/**
 * S-639 B2 (D-499 headless parity): tracks and instruments on a project of the engine core: `dsl_track_create`
 * (track-operations.ts), `rack_set_instrument` and `dsl_set_instrument_sampler` (rack-operations.ts). The legacy
 * replies, through a panel's routed host methods (core-panel-route.ts): `createTrack`, `loadSynthPlugin`,
 * `setTrackInstrumentSampler`. `list_instruments` reads the machine's plugin scan and `CheckSurgeXTLoadable` forces a
 * rescan of it, both machine-level (nothing of the project), so they run as they are (tool-core-classification.ts).
 *
 * Differences, on purpose:
 *   - `dsl_track_create`: every core track belongs to a panel (S-497 `app.owner`), so the track is made by the panel
 *     its role names (bass → the bass panel, pads / atmospheres → the pad panel, any other role or none → the synth
 *     panel; so the drum and percussion roles kicks, snares, hats, 808s and perc land on the synth panel, as the tool's
 *     description says), empty (no instrument), as the legacy track is. In the ACTIVE scene it is the panel's own
 *     createTrack; in another scene (S-639 B2b) the same document by one track.insert (core-plugin-hosting.ts
 *     coreInsertPanelTrack: owner meta, role, the panel's bus there, its track limit), with no UI or playback side
 *     effect. A name already used by a track of the same role in the scene is refused, as v1's UNIQUE index refused it. No music-DB row, no track
 *     pool (D-488);
 *   - `dsl_set_instrument_sampler`: the owning panel's sampler (its validation and words); no tracks-row lookup and no
 *     sound-history row on core (dsl_sound_history is not served there);
 *   - the panel's ownership rule: a track no panel owns is refused in words.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { coreScenes, coreTracks, findCoreScene, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { coreDocOr, coreOwnedTrack, hostErrorCode, hostErrorText, invokeOwnerHost } from './core-panel-route';

export type CoreInstrumentToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const SYNTH_PANEL = '@signalsandsorcery/synth-generator';
const BASS_PANEL = '@signalsandsorcery/bass-generator';
const PAD_PANEL = '@signalsandsorcery/pad-generator';

/** The panel that makes (and owns) a core track of `role` (see the header). */
export function corePanelForRole(role: string | undefined): string {
  const r = (role ?? '').trim().toLowerCase();
  if (r === 'bass') return BASS_PANEL;
  if (r === 'pads' || r === 'atmospheres') return PAD_PANEL;
  return SYNTH_PANEL;
}

function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/** The legacy duplicate-name reply (a name already used in the scene). */
function duplicateName(action: string, name: string, sceneId: string): OperationResult {
  return {
    success: false,
    action,
    message: `A track named '${name}' already exists in this scene`,
    error: 'Duplicate track name',
    suggestion: `Pick a different name (try '${name} 2' or '${name} (alt)'), or call dsl_track_delete first if you intended to replace it. Use dsl_list_tracks or scene_get_tracks to see existing names.`,
    changes: { duplicateName: name, sceneId },
  };
}

async function createTrack(params: Record<string, unknown>, backgroundSceneId?: string, beforeInsert?: () => void): Promise<OperationResult> {
  const action = 'track_create';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const name = typeof params.name === 'string' ? params.name : '';
  const role = typeof params.role === 'string' && params.role.trim() !== '' ? params.role.trim() : undefined;
  const active = activeScene(d.doc);
  if (!active) {
    const remediation = mkRemediation('no_active_scene', { fix: 'Create a scene first (scene_create).' });
    return { success: false, action, message: 'The project has no scene', error: 'No active scene', remediation, suggestion: remediationToSuggestion(remediation) };
  }
  let scene: CoreScene = active;
  if (backgroundSceneId !== undefined) {
    const found = findCoreScene(d.doc.project, backgroundSceneId)?.scene;
    if (!found) return { success: false, action, message: 'The scene is gone', error: 'scene_not_found' };
    scene = found;
  } else if (typeof params.sceneId === 'string' && params.sceneId.trim() !== '') {
    const s = await findSceneBySelector(params.sceneId, 'dsl_track_create');
    if (!s.ok) return s.errorResult;
    scene = findCoreScene(d.doc.project, s.sceneId)?.scene ?? active;
  }
  const panel = corePanelForRole(role);
  // v1's UNIQUE (project, scene, role) on the name (migration 051): a role-less track is never a duplicate
  if (name !== '' && role !== undefined && scene.tracks.some((t) => t.name === name && t.role === role)) return duplicateName(action, name, scene.id);
  let handle: PluginTrackHandle;
  try {
    if (backgroundSceneId === undefined && scene.id === active.id) {
      // the active scene: the panel's own add-track (its meter gate and limit)
      handle = await invokeOwnerHost<PluginTrackHandle>(panel, 'createTrack', [{ ...(name ? { name } : {}), ...(role ? { role } : {}), loadSynth: false }], scene.id);
    } else {
      // S-639 B2b: another scene: the same document as the panel's empty createTrack (one track.insert), with no UI or
      // playback side effect (the panels' active scene stays where it is)
      const { coreInsertPanelTrack } = await import('../../services/core-plugin-hosting');
      const { panelMaxTracks, assertPanelSceneMeter } = await import('../../ipc-plugin-host');
      const maxTracks = panelMaxTracks(panel);
      handle = await coreInsertPanelTrack(panel, scene.id, {
        ...(name ? { name } : {}),
        ...(role ? { role } : {}),
        ...(maxTracks !== undefined ? { maxTracks } : {}),
        assertSceneMeter: (id: string) => assertPanelSceneMeter(panel, id),
        ...(beforeInsert ? { beforeInsert } : {}),
      });
    }
  } catch (err: unknown) {
    const msg = hostErrorText(err);
    if (/already exists|duplicate/i.test(msg)) return duplicateName(action, name, scene.id);
    return { success: false, action, message: 'Failed to create track', error: msg, suggestion: 'Check that a project is bound and the scene exists. Call project_get_status to confirm.' };
  }
  return {
    success: true,
    action,
    message: `Created track '${handle.name}'${role ? ` with role '${role}'` : ''}`,
    targets: [{ index: 0, name: handle.name, guid: handle.id }],
    changes: { trackId: handle.id, trackGuid: handle.id, name: handle.name, role, sceneId: scene.id, panel },
    guid: handle.id,
    trackName: handle.name,
    events: [makeDomainEvent('track:created', { sceneId: scene.id, trackId: handle.id, engineTrackId: handle.id, ...(role ? { role } : {}), displayName: handle.name, kind: 'synth' })],
  };
}

const dslTrackCreate: CoreInstrumentToolHandler = (params) => createTrack(params);
/** The same admission, ownership, naming, meter and limit rules without moving a panel's focus. */
export function coreCreateTrackInScene(params: Record<string, unknown>, sceneId: string, beforeInsert?: () => void): Promise<OperationResult> {
  return createTrack(params, sceneId, beforeInsert);
}

/** The legacy `trackGuid` / `trackIndex` pair (the index: the document's track order, the engine list's on core). */
async function trackFromGuidOrIndex(action: string, doc: CoreDocument, params: Record<string, unknown>): Promise<{ ok: true; trackId: string } | { ok: false; fail: OperationResult }> {
  const guid = typeof params.trackGuid === 'string' && params.trackGuid !== '' ? params.trackGuid : undefined;
  if (guid) {
    if (findCoreTrack(doc.project, guid)) return { ok: true, trackId: guid };
    const found = await findTrackBySelector(guid, action);
    return found.ok ? { ok: true, trackId: found.trackId } : { ok: false, fail: found.errorResult };
  }
  if (typeof params.trackIndex === 'number') {
    const t = coreTracks(doc.project)[params.trackIndex]?.track.id;
    if (t) return { ok: true, trackId: t };
  }
  return { ok: false, fail: { success: false, action, message: 'Track identifier required', error: 'Either trackGuid or trackIndex must be provided' } };
}

const rackSetInstrument: CoreInstrumentToolHandler = async (params) => {
  const action = 'rack_set_instrument';
  const presetPath = typeof params.presetPath === 'string' ? params.presetPath : '';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const t = await trackFromGuidOrIndex(action, d.doc, params);
  if (!t.ok) return t.fail;
  const owned = coreOwnedTrack(action, t.trackId);
  if (!owned.ok) return owned.fail;
  let pluginIndex: number;
  try {
    pluginIndex = await invokeOwnerHost<number>(owned.owner, 'loadSynthPlugin', [t.trackId, 'Surge XT']);
  } catch (err: unknown) {
    const msg = hostErrorText(err);
    return {
      success: false,
      action,
      message: 'Failed to load instrument plugin',
      error: msg,
      suggestion:
        'If you wanted a role-appropriate instrument (not a specific .fxp file), prefer `add_instrument` — it picks a Surge XT preset matching the track role and applies it correctly. Example: `sas add_instrument name="Bass" role="bass" prompt="walking bass"`.',
      remediation: { category: 'engine_unreachable', reason: `Surge XT failed to load on track ${t.trackId}: ${msg}.`, fix: 'Use `add_instrument` for role-based preset selection (handles the load + preset apply chain), OR confirm Surge XT is installed and indexed.', cli: 'sas help add_instrument' },
    };
  }
  const base = presetPath.split('/').pop() ?? presetPath;
  return {
    success: true,
    action,
    message: presetPath
      ? `Loaded empty Surge XT shell on track ${t.trackId} (presetPath="${base}" was accepted but is currently a no-op — call setPluginState to apply preset state, or use add_instrument)`
      : `Loaded empty Surge XT shell on track ${t.trackId} (no preset applied — use add_instrument for role-driven preset selection)`,
    changes: { trackId: t.trackId, presetPath, pluginIndex, presetApplied: false },
  };
};

const dslSetInstrumentSampler: CoreInstrumentToolHandler = async (params) => {
  const action = 'dsl_set_instrument_sampler';
  const invalid = (reason: string, fix: string): OperationResult => {
    const remediation = mkRemediation('validation_failed', { reason, fix });
    return { success: false, action, message: reason, error: reason, suggestion: remediationToSuggestion(remediation), remediation };
  };
  const name = String(params.name ?? '').trim();
  if (!name) return invalid('name is required.', 'Pass a short display name, e.g. name="Soft Piano".');
  const zonesRaw = params.zones;
  if (!Array.isArray(zonesRaw) || zonesRaw.length === 0) return invalid('zones must contain at least one zone.', 'Pass zones=[{samplePath, rootKey, minKey, maxKey}].');
  const zones: Array<{ samplePath: string; rootKey: number; minKey: number; maxKey: number; openEnded?: boolean }> = [];
  let prevMax = -1;
  const inRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 127;
  for (let i = 0; i < zonesRaw.length; i++) {
    const z = (typeof zonesRaw[i] === 'object' && zonesRaw[i] !== null ? zonesRaw[i] : {}) as Record<string, unknown>;
    const samplePath = typeof z.samplePath === 'string' ? z.samplePath : '';
    const rootKey = Number(z.rootKey);
    const minKey = Number(z.minKey);
    const maxKey = Number(z.maxKey);
    if (!samplePath || !inRange(rootKey) || !inRange(minKey) || !inRange(maxKey) || minKey > maxKey) {
      return invalid(`zone ${i} has invalid fields.`, 'Each zone needs samplePath (string) and integer rootKey/minKey/maxKey in 0-127 with minKey <= maxKey.');
    }
    if (minKey <= prevMax) return invalid(`zones must be disjoint and ordered low to high (zone ${i} minKey=${minKey} overlaps prevMax=${prevMax}).`, 'Sort zones by key range and remove overlaps.');
    prevMax = maxKey;
    zones.push({ samplePath, rootKey, minKey, maxKey, openEnded: z.openEnded === true });
  }
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const tg = await findTrackBySelector(String(params.track ?? ''), action);
  if (!tg.ok) return tg.errorResult;
  const owned = coreOwnedTrack(action, tg.trackId);
  if (!owned.ok) return owned.fail;
  if (owned.track.audioClips.length > 0) {
    const remediation = mkRemediation('track_not_found', {
      reason: `"${tg.trackName}" is not a generator track — the pitched sampler applies to synth/drum/instrument tracks, not sample/audio (loop/stem) tracks.`,
      fix: 'Pick a generator track (see dsl_list_tracks), or add one via dsl_track_create.',
    });
    return { success: false, action, message: `"${tg.trackName}" cannot host the instrument sampler`, error: 'not a generator track', suggestion: remediationToSuggestion(remediation), remediation };
  }
  try {
    await invokeOwnerHost<void>(owned.owner, 'setTrackInstrumentSampler', [tg.trackId, { name, zones }]);
  } catch (err: unknown) {
    const remediation = mkRemediation(hostErrorCode(err) === 'VALIDATION_ERROR' ? 'validation_failed' : 'engine_unreachable', { reason: `The engine rejected the sampler configuration: ${hostErrorText(err)}` });
    return { success: false, action, message: `Failed to set instrument sampler on "${tg.trackName}"`, error: hostErrorText(err), suggestion: remediationToSuggestion(remediation), remediation };
  }
  return {
    success: true,
    action,
    message: `Assigned "${name}" (${zones.length} zone${zones.length === 1 ? '' : 's'}) to "${tg.trackName}"`,
    changes: { track: tg.trackName, trackId: tg.trackId, name, zoneCount: zones.length },
    events: [makeDomainEvent('track:instrument-changed', { trackId: tg.trackId, instrumentName: name })],
    nextSteps: [{ description: 'Hear it — play the scene', cli: 'sas run play_scene', mcp: { tool: 'play_scene', args: {} }, priority: 'primary' }],
  };
};

/** The S-639 B2 tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_INSTRUMENT_TOOL_HANDLERS: Readonly<Record<string, CoreInstrumentToolHandler>> = {
  dsl_track_create: dslTrackCreate,
  rack_set_instrument: rackSetInstrument,
  dsl_set_instrument_sampler: dslSetInstrumentSampler,
};
