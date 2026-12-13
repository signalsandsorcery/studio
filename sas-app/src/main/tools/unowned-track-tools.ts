/**
 * #585: `track_list_unowned`, the read behind the composer's "Other tracks" section and its headless equivalent.
 *
 * The composer lists a core track only inside the panel its `meta['app.owner']` names (core-host-methods.ts
 * `ownedInScene`) and renders only enabled panels (LoopWorkstation `builtinEnabled`). A track with no owner, or whose
 * owner is not registered (retired, uninstalled) or is disabled, therefore plays and is shown nowhere. This tool lists
 * exactly those tracks, with the ids the existing mix tools take (dsl_track_mute / _solo / _volume / _delete), and the
 * project and open epoch it read, so a later action can check it still targets the same document.
 *
 * Read-only and core only (the app runs only the core, D-653): it reads the open core document, never the engine.
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { UnownedReason, UnownedTrack, UnownedTrackList } from '../../shared/types/unowned-tracks';
import { coreTracks, type CoreDocument } from '../services/core-document';
import { activeCoreDocument } from '../services/core-document-runtime';
import { getCurrentCoreProject } from '../services/core-project-state';
import { META_REGISTRY } from '../services/core-meta';
import { PluginRegistry } from '../services/plugin-registry';
import { mkRemediation } from '../services/next-steps-engine';
import { dbToSlider } from '../../shared/utils/volume-conversion';

export const TRACK_LIST_UNOWNED = 'track_list_unowned';

/** How the app knows an owner: not registered, registered but disabled, or shown (registered and enabled). */
export type OwnerStatus = (pluginId: string) => 'shown' | 'not_installed' | 'disabled';

/** Pure: the tracks of a core document that no panel shows, optionally only one scene's. */
export function unownedFromCoreDocument(doc: CoreDocument, ownerStatus: OwnerStatus, sceneId?: string): UnownedTrack[] {
  const out: UnownedTrack[] = [];
  for (const p of coreTracks(doc.project)) {
    if (sceneId && p.scene.id !== sceneId) continue;
    const raw = p.track.meta[META_REGISTRY.track.owner];
    const owner = typeof raw === 'string' && raw.length > 0 ? raw : null;
    let reason: UnownedReason;
    if (owner === null) {
      reason = 'no_owner';
    } else {
      const status = ownerStatus(owner);
      if (status === 'shown') continue;
      reason = status;
    }
    out.push({
      trackId: p.track.id,
      name: p.track.name,
      sceneId: p.scene.id,
      ownerPluginId: owner,
      reason,
      muted: p.track.muted,
      soloed: p.track.soloed,
      volume: dbToSlider(p.track.levelDb),
      volumeDb: p.track.levelDb,
    });
  }
  return out;
}

/** The app's plugin registry as an OwnerStatus. */
export const registryOwnerStatus: OwnerStatus = (pluginId: string) => {
  const reg = PluginRegistry.getInstance().get(pluginId);
  if (!reg) return 'not_installed';
  return reg.enabled ? 'shown' : 'disabled';
};

function sceneParam(params: Record<string, unknown>): string | undefined {
  return typeof params.sceneId === 'string' && params.sceneId.length > 0 ? params.sceneId : undefined;
}

/** The core route (core/core-tool-handlers.ts registers it) and the tool's own handler: the open core document only. */
export async function coreListUnownedTracks(
  params: Record<string, unknown>,
  doc: CoreDocument,
  ownerStatus: OwnerStatus = registryOwnerStatus
): Promise<OperationResult> {
  const sceneId = sceneParam(params);
  const list: UnownedTrackList = {
    projectId: getCurrentCoreProject()?.id ?? '',
    openEpoch: doc.openEpoch,
    sceneId: sceneId ?? null,
    tracks: unownedFromCoreDocument(doc, ownerStatus, sceneId),
  };
  return {
    success: true,
    action: TRACK_LIST_UNOWNED,
    message: `${list.tracks.length} track(s) no panel shows`,
    changes: { ...list, count: list.tracks.length },
  };
}

export const track_list_unowned: ToolDefinition = {
  name: TRACK_LIST_UNOWNED,
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'track list-unowned',
    examples: ['sas run track_list_unowned', 'sas run track_list_unowned -p sceneId=<scene id>'],
  },
  description: `List the tracks no composer panel shows: tracks with no owner, or owned by a panel that is not installed (e.g. Synth V's vocal lanes after its removal) or is disabled. They still play.

WHEN TO USE: the user hears tracks they cannot see, or asks about a missing or disabled panel's tracks; before muting, soloing, levelling or deleting such a track.
WHEN NOT TO USE: for every track, use dsl_list_tracks.
INPUTS: sceneId (optional — only that scene's tracks).
OUTPUTS: success → { changes: { projectId, openEpoch, sceneId, tracks: [{ trackId, name, sceneId, ownerPluginId, reason ('no_owner' | 'not_installed' | 'disabled'), muted, soloed, volume, volumeDb }], count } }. Pass trackId to dsl_track_mute / dsl_track_solo / dsl_track_volume / dsl_track_delete.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Only this scene. Omit for the whole project.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const a = activeCoreDocument();
    if (!a) {
      return { success: false, action: TRACK_LIST_UNOWNED, message: 'No project is open', error: 'No project bound', remediation: mkRemediation('no_project_bound') };
    }
    return coreListUnownedTracks(params, a.doc);
  },
};
