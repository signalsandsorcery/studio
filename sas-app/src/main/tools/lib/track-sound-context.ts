/**
 * Track → sound-context resolver.
 *
 * The sound-history / preset tools operate on a track's "sound" (synth preset,
 * drum sample, or instrument zones) which is persisted in the `plugin_data`
 * table keyed by the track's DB id, owning scene, and owning plugin. The agent
 * resolves a track to its ENGINE id via `findTrackBySelector`; this helper
 * augments that with the DB id, scene id, and plugin family needed to read /
 * write the per-track sound history.
 *
 * Sample (loops) / audio (stems) tracks have no sound history — they resolve to
 * an `unsupported_value` remediation, as do any rows with an unrecognised
 * plugin family.
 *
 * project_id scoping is mandatory (CLAUDE.md): scene_id and engine_track_id are
 * reused across projects.
 */

import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

export type SoundFamily = 'synth' | 'drum' | 'instrument';

export interface TrackSoundContext {
  /** tracks.id — the DB UUID; namespaces the soundHistory key (`track:<dbId>:...`). */
  dbId: string;
  /** DB scene UUID (tracks.scene_id) — the plugin_data scope_id. */
  sceneId: string;
  /** Owning plugin id — the plugin_data plugin_id namespace. */
  pluginId: string;
  family: SoundFamily;
  engineTrackId: string;
  displayName: string;
}

const PLUGIN_FAMILY: Readonly<Record<string, SoundFamily>> = {
  '@signalsandsorcery/synth-generator': 'synth',
  '@signalsandsorcery/drum-generator': 'drum',
  '@signalsandsorcery/instrument-generator': 'instrument',
  // Bass voices persist their Surge preset in tracks.preset_state exactly
  // like synth tracks — same snapshot shape, same apply path.
  '@signalsandsorcery/bass-generator': 'synth',
  // Ensemble voices: same Surge preset persistence as bass/synth.
  '@signalsandsorcery/ensemble-generator': 'synth',
  // Arp voices: same Surge preset persistence as bass/synth/ensemble.
  '@signalsandsorcery/arp-generator': 'synth',
  // Pad voices: same Surge preset persistence as bass/synth/ensemble/arp.
  '@signalsandsorcery/pad-generator': 'synth',
};

/** Map an owning plugin id to its sound family, or null when unrecognised. */
export function familyFromPluginId(pluginId: string | null | undefined): SoundFamily | null {
  if (!pluginId) return null;
  return PLUGIN_FAMILY[pluginId] ?? null;
}

/**
 * Resolve an engine track id (already validated by `findTrackBySelector`) to its sound context: the legacy route's,
 * retired with the music DB. Core projects resolve theirs in core/core-sound-history-handlers.
 */
export function resolveTrackSoundContext(
  engineTrackId: string,
  trackName: string,
  projectId: string,
  action: string,
): { ok: true; ctx: TrackSoundContext } | { ok: false; errorResult: OperationResult } {
  // A core project takes core/core-sound-history-handlers (its own context). The legacy context was the track's
  // retired music-DB row (D-672): it throws as getDatabase() did here.
  throw new LegacyDatabaseRetiredError(`${action}: ${trackName} (${engineTrackId}) in ${projectId}`);
}
