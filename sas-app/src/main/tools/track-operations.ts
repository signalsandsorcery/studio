/**
 * Track Operations
 *
 * Create, list, mute, solo tracks via the legacy engine.
 * Migrated from src/mcp-server/dsl/tools/track-operations.ts
 * (rewrote callLua -> EngineClient)
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { track_list_unowned } from './unowned-track-tools';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent, type TrackKind } from '../../shared/types/domain-events';
import { createTrackWithEngine } from '../services/track-service';
import { TrackBirthError } from '../services/atomic-track-birth';
import { scheduleProjectSave } from '../services/debounced-project-save';
import type { TrackMixField } from '../services/track-mix-persistence';
import {
  requireActiveScene,
  requireProjectAsync,
  findTrackBySelector,
  findSceneBySelector,
} from './lib/prerequisites';
import { engineFailureRemediation, mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import {
  LLM_PROMPT_ROLES,
  LLM_PROMPT_ROLES_TUPLE,
} from '../../music-engine/constants/instrument-classification';

/**
 * Serialise track creation to prevent concurrent engine races (two
 * createTrack calls in flight at once can produce corrupted legacy engine
 * state). This is about ENGINE SAFETY and is separate from idempotency
 * dedup — it serialises even legitimately-distinct creates.
 *
 * Idempotency dedup (same-retry short-circuit) is now handled centrally by
 * IdempotencyCache in ToolRegistry; agents pass `idempotencyKey` in the
 * execute() params and get safe retries automatically. See
 * src/main/services/idempotency-cache.ts and Section 8 of the design doc.
 */
let trackCreationLock: Promise<void> = Promise.resolve();

async function withTrackCreationLock<T>(fn: () => Promise<T>): Promise<T> {
  const previousLock = trackCreationLock;
  let releaseLock: () => void;
  trackCreationLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  await previousLock;
  try {
    return await fn();
  } finally {
    releaseLock!();
  }
}

export const dsl_track_create: ToolDefinition = {
  name: 'dsl_track_create',
  cli: {
    command: 'track create',
    examples: [
      'sas track create --name Bass --role bass',
      'sas run dsl_track_create -p name=Bass -p role=bass',
      'sas track create --name Pad --role pads --scene-id <sceneId>',
    ],
  },
  description: `Create a new (empty) track inside a scene. The track has no MIDI content or instrument until you fill it with another tool.

WHEN TO USE: User wants to add an instrument/part to a scene ("add a bass", "give me a pad", "I need a drum track"). Use as the first step before dsl_generate_midi. Also use when an error response's suggestion says "Call dsl_track_create".
WHEN NOT TO USE: For a fully-AI-composed track (empty track + generated MIDI + preset selection in one step), use add_instrument. To build an entire scene of tracks at once, use compose_scene. For sample tracks, use add_sample_track (when available).
INPUTS: name="Bass" (string, optional — auto-generated if empty), role="bass"|"keys"|"lead"|"pads"|"strings"|"brass"|"winds"|"bells"|"plucked"|"kicks"|"snares"|"hats"|"808s"|"perc"|"atmospheres"|"fx"|"vocals" (string, optional but recommended — must be a Surge XT-backed InstrumentType; legacy aliases like "drums"/"melody"/"chords"/"arp"/"pad" are NOT supported), sceneId="abc-123" (string, optional — defaults to the active scene to prevent ROOT-level orphans).
OUTPUTS: success → { guid, trackName, changes: { name, role, sceneId } } and emits track:created. Failure → { suggestion } with guidance if no project or scene is bound.
NEW-ENGINE PROJECTS: the track belongs to the panel its role names: bass → the Bass panel, pads/atmospheres → the Pad panel, every other role or none → the Synth panel. That includes the drum and percussion roles (kicks, snares, hats, 808s, perc): they land on the Synth panel, not on a drum panel.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Track name' },
      role: { type: 'string', canonical: 'instrument_type', description: 'Track role — must be a Surge XT-backed InstrumentType (e.g. bass, keys, lead, pads, kicks, snares, hats, 808s, perc).' },
      sceneId: { type: 'string', description: 'Engine scene ID to assign the track to (prevents ROOT-level orphans)' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId:   { type: 'string', description: 'Engine track id; the canonical selector for FX, MIDI, and routing tools.' },
      trackGuid: { type: 'string', description: 'Alias for trackId — accepted as `trackGuid` by the generate-midi tools.' },
      name:      { type: 'string', description: 'Final display name (auto-generated when caller passed empty).' },
      role:      { type: 'string', description: 'Role as resolved (or undefined when caller did not pass one).' },
      sceneId:   { type: 'string', description: 'Resolved scene this track was attached to.' },
    },
    required: ['trackId', 'trackGuid', 'name', 'sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const name = (params.name as string | undefined) ?? '';
    const role = params.role as string | undefined;
    let sceneId = params.sceneId as string | undefined;
    /** The scene's DB UUID when the selector named one (S-107). */
    let dbSceneId: string | undefined;

    // Prerequisite: if sceneId not provided, fall back to the active scene
    // (prevents creating root-level orphans, per the schema hint on sceneId).
    if (!sceneId) {
      const activeCheck = requireActiveScene('dsl_track_create');
      if (!activeCheck.ok) return activeCheck.errorResult;
      sceneId = activeCheck.sceneId;
    } else {
      // Validate the supplied sceneId actually exists
      const sceneCheck = await findSceneBySelector(sceneId, 'dsl_track_create');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      sceneId = sceneCheck.sceneId;
      // S-107: the resolver answers with the ENGINE id; the DB row needs the scene's UUID. Mapping
      // an engine id back through the cached engine_item_id fails when that column is stale or
      // NULL (it goes stale on every reload) — the track row was born with scene_id NULL.
      dbSceneId = sceneCheck.dbSceneId;
    }

    const resolvedSceneId = sceneId;

    // Engine-level serialisation (not dedup). Idempotency dedup is applied
    // by ToolRegistry when the caller supplies `idempotencyKey`.
    return withTrackCreationLock(async (): Promise<OperationResult> => {
      try {
        const result = await createTrackWithEngine({
          name,
          role,
          engineSceneId: resolvedSceneId,
          ...(dbSceneId ? { sceneId: dbSceneId } : {}),
        });

        // Infer the track kind from the role. We default to 'synth' since
        // `dsl_track_create` covers MIDI/synth tracks today — sample tracks
        // go through `add_sample_track` (pilot-scheduled for Phase 1b) and
        // audio tracks are created by the audio-processing pipeline.
        const kind: TrackKind = 'synth';

        return {
          success: true,
          action: 'track_create',
          message: `Created track '${result.trackName}'${role ? ` with role '${role}'` : ''}${result.fromPool ? ' (from pool)' : ''}`,
          targets: [{ index: 0, name: result.trackName, guid: result.engineTrackId }],
          // trackId is load-bearing: downstream plan steps (e.g. dsl_generate_midi)
          // resolve `${steps.<id>.outputs.trackId}`. plan-executor's extractOutputs
          // surfaces `changes.trackId / trackGuid / id` as the canonical trackId,
          // so include it here. Otherwise the make_beat composite fails apply with
          // "Step '...' outputs has no key 'trackId'. Available: sceneId".
          changes: {
            trackId: result.engineTrackId,
            trackGuid: result.engineTrackId,
            name: result.trackName,
            role,
            sceneId: resolvedSceneId,
          },
          guid: result.engineTrackId,
          trackName: result.trackName,
          events: [
            makeDomainEvent('track:created', {
              sceneId: resolvedSceneId,
              trackId: result.engineTrackId,
              engineTrackId: result.engineTrackId,
              role,
              displayName: result.trackName,
              kind,
            }),
          ],
        };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        // Migration 051 adds UNIQUE(project_id, scene_id, display_name).
        // Translate that into an actionable suggestion instead of leaking
        // the raw SQLite error to the agent. The atomic birth saga raises the
        // same condition as a typed TrackBirthError BEFORE any engine side
        // effect (docs/atomic-track-birth.md).
        const isUniqueViolation =
          (error instanceof TrackBirthError && error.code === 'DUPLICATE_TRACK_NAME') ||
          /UNIQUE constraint failed|SQLITE_CONSTRAINT.*tracks/i.test(msg);
        if (isUniqueViolation) {
          return {
            success: false,
            action: 'track_create',
            message: `A track named '${name}' already exists in this scene`,
            error: 'Duplicate track name',
            suggestion:
              `Pick a different name (try '${name} 2' or '${name} (alt)'), or call dsl_track_delete first if you intended to replace it. Use dsl_list_tracks or scene_get_tracks to see existing names.`,
            changes: { duplicateName: name, sceneId: resolvedSceneId },
          };
        }
        return {
          success: false,
          action: 'track_create',
          message: 'Failed to create track',
          error: msg,
          suggestion: 'Check that a project is bound and the active scene exists. Call project_get_status to confirm.',
        };
      }
    });
  },
};

export const dsl_list_tracks: ToolDefinition = {
  name: 'dsl_list_tracks',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'track list',
    examples: [
      'sas track list',
      'sas track list --scene-id Verse',
      'sas --json track list',
    ],
  },
  description: `List every track in the current project across all scenes. Primary ad-hoc discovery call when the agent needs to find a track by name.

WHEN TO USE: User asks "what tracks do I have?", "show me every track", or you need to resolve a track name to an id across scene boundaries.
WHEN NOT TO USE: For tracks in a specific scene, use scene_get_tracks (less noisy). For tracks in the active scene's context plus musical state, use get_musical_context.
INPUTS: No parameters.
OUTPUTS: success → { changes: { trackNames, trackCount, tracks } }. Failure → { error, suggestion } on engine comm issues. On a project of the new engine every track also carries its freeze mark, whoever made the track: frozen, stale, staleReasons (midi, chain, role, tempo, length, meter, rate; timing for a freeze that does not say which of the last four moved).`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.getTrackList();
      if (!result.ok) {
        return {
          success: false,
          action: 'list_tracks',
          message: 'Failed to list tracks',
          error: result.error || 'Unknown error',
          suggestion: 'Check that the audio engine is running and reachable.',
        };
      }
      const tracks = result.data || [];
      return {
        success: true,
        action: 'list_tracks',
        message: `Found ${tracks.length} track${tracks.length === 1 ? '' : 's'}`,
        // Semantic-first (agent-facing names), with legacy full track array for back-compat
        changes: { trackNames: tracks.map((t) => t.name), trackCount: tracks.length, tracks },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'list_tracks', message: 'Failed to list tracks', error: msg };
    }
  },
};

export const dsl_track_delete: ToolDefinition = {
  name: 'dsl_track_delete',
  cli: {
    command: 'track delete',
    examples: [
      'sas track delete Bass',
      'sas run dsl_track_delete -p trackId=Bass',
    ],
  },
  description: `Delete a single track from the project (engine + DB). SAFE TO CALL: every deletion is auto-checkpointed and reversible via sas_history_undo, so don't hesitate when the user clearly asks for it.

WHEN TO USE: Any user request that maps to "delete / remove / drop / get rid of / kill / nuke / throw away / trash" + a specific track ("delete the keys", "remove the bass", "delete the track called doomed-track", "get rid of the snare", "drop the hihat from the project"). Call this tool directly — do NOT ask the user to confirm; the operation is undoable. Resolves the target by name, partial name, or engine id.
WHEN NOT TO USE: To delete an entire scene's worth of tracks, use scene_delete (it cascades to children). To mute/disable without deleting, use dsl_track_mute or set_track_volume 0.
INPUTS: trackId="Bass" (name, partial name, or engine id — required).
OUTPUTS: success → { changes: { trackName, trackId }, events: [track:deleted] }. Failure → { suggestion, changes.availableTracks } when the target doesn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: {
        type: 'string',
        description:
          'Track selector: an engine id, the display name, OR a partial name. Resolved via findTrackBySelector — pass whichever the user mentioned.',
      },
    },
    required: ['trackId'],
  },
  async handler(params): Promise<OperationResult> {
    const trackId = params.trackId as string;
    const check = await findTrackBySelector(trackId, 'track_delete');
    if (!check.ok) return check.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.deleteTrack(check.trackId);
      if (!result.ok) {
        return { success: false, action: 'track_delete', message: `Failed to delete '${check.trackName}'`, error: result.error || 'Unknown error' };
      }
      // The DB row's cleanup was the retired music DB's (D-672), whose write threw and was logged; dsl_track_delete is
      // core-routed on a core project.
      // Persist via the DEBOUNCED save (deck-op deferral + rate limiting) —
      // a synchronous projectSave() here would block audio during playback,
      // but skipping the save entirely let deleted ghost tracks resurrect on
      // the next project load (dark174 incident, docs/atomic-track-birth.md).
      scheduleProjectSave(engine);
      return {
        success: true,
        action: 'track_delete',
        message: `Deleted track '${check.trackName}'`,
        changes: { trackName: check.trackName, trackId: check.trackId },
        events: [makeDomainEvent('track:deleted', { trackId: check.trackId })],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_delete', message: 'Failed to delete track', error: msg };
    }
  },
};

export const dsl_track_mute: ToolDefinition = {
  name: 'dsl_track_mute',
  emits: ['track:mute-changed'],
  cli: {
    command: 'track mute',
    examples: [
      'sas track mute --track-id Bass --mute',
      'sas run dsl_track_mute -p trackId=Bass -p mute=true',
    ],
  },
  description: `Mute or unmute a single track. Non-destructive — the track stays in the scene, just silenced on the output.

WHEN TO USE: User wants to hear the scene without one track ("mute the bass", "turn off the drums briefly"). Also use for isolation when pairing with dsl_track_solo.
WHEN NOT TO USE: To mute an entire scene, use scene_set_mute. For permanent removal, use dsl_track_delete.
INPUTS: trackId="Bass" (name or engine id — required), mute=true (boolean, required).
OUTPUTS: success → { changes: { trackName, muted, trackId }, events: [track:mute-changed] }. Failure → { suggestion, changes.availableTracks } when the target doesn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: {
        type: 'string',
        description:
          'Track selector — accepts engine track id, display name (e.g. "Kick"), or role (e.g. "kicks", "bass"). Resolved via findTrackBySelector with ambiguity clarification.',
      },
      mute: { type: 'boolean', description: 'True to mute, false to unmute' },
    },
    required: ['trackId', 'mute'],
  },
  async handler(params): Promise<OperationResult> {
    const trackId = params.trackId as string;
    const mute = params.mute as boolean;
    const check = await findTrackBySelector(trackId, 'track_mute');
    if (!check.ok) return check.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setTrackMute(check.trackId, mute);
      if (!result.ok) {
        return { success: false, action: 'track_mute', message: `Failed to ${mute ? 'mute' : 'unmute'} '${check.trackName}'`, error: result.error || 'Unknown error' };
      }
      return {
        success: true,
        action: 'track_mute',
        message: `'${check.trackName}' ${mute ? 'muted' : 'unmuted'}`,
        changes: { trackName: check.trackName, muted: mute, trackId: check.trackId },
        events: [makeDomainEvent('track:mute-changed', { trackId: check.trackId, muted: mute })],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_mute', message: 'Failed to set mute', error: msg };
    }
  },
};

export const dsl_track_solo: ToolDefinition = {
  name: 'dsl_track_solo',
  emits: ['track:solo-changed'],
  cli: {
    command: 'track solo',
    examples: [
      'sas track solo --track-id Bass --solo',
      'sas run dsl_track_solo -p trackId=Bass -p solo=true',
    ],
  },
  description: `Solo a single track (mutes every other track in the scene) or unsolo it (restore previous mute states).

WHEN TO USE: User wants to hear one track in isolation ("solo the bass", "let me hear just the drums", "mute everything else"). Unsolo returns tracks to their prior mute state.
WHEN NOT TO USE: To silence one track, use dsl_track_mute. To isolate multiple tracks, solo them each in turn — the engine's solo-stack model mutes everything else.
INPUTS: trackId="Bass" (name or engine id — required), solo=true (boolean, required).
OUTPUTS: success → { changes: { trackName, soloed, trackId }, events: [track:solo-changed] }. Failure → { suggestion, changes.availableTracks } when the target doesn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: {
        type: 'string',
        description:
          'Track selector — accepts engine track id, display name (e.g. "Kick"), or role (e.g. "kicks", "bass"). Resolved via findTrackBySelector with ambiguity clarification.',
      },
      solo: { type: 'boolean', description: 'True to solo, false to unsolo' },
    },
    required: ['trackId', 'solo'],
  },
  async handler(params): Promise<OperationResult> {
    const trackId = params.trackId as string;
    const solo = params.solo as boolean;
    const check = await findTrackBySelector(trackId, 'track_solo');
    if (!check.ok) return check.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setTrackSolo(check.trackId, solo);
      if (!result.ok) {
        return { success: false, action: 'track_solo', message: `Failed to ${solo ? 'solo' : 'unsolo'} '${check.trackName}'`, error: result.error || 'Unknown error' };
      }
      return {
        success: true,
        action: 'track_solo',
        message: `'${check.trackName}' ${solo ? 'soloed' : 'unsoloed'}`,
        changes: { trackName: check.trackName, soloed: solo, trackId: check.trackId },
        events: [makeDomainEvent('track:solo-changed', { trackId: check.trackId, soloed: solo })],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_solo', message: 'Failed to set solo', error: msg };
    }
  },
};

/**
 * S-390 (design C): the fader / pan the engine accepted also goes to the DB row the next open re-applies, scoped to
 * the bound project (engine ids repeat across projects). Best-effort: no project, no row or no DB → false; the
 * engine change stands either way.
 */
function persistMix(_engineTrackId: string, _field: TrackMixField, _value: number): boolean {
  // The row was the retired music DB's (D-672), whose write threw into "skipped".
  return false;
}

export const dsl_track_volume: ToolDefinition = {
  name: 'dsl_track_volume',
  emits: ['track:volume-changed'],
  cli: {
    command: 'track volume',
    examples: [
      'sas track volume --track-id Bass --volume 0.75',
      'sas run dsl_track_volume -p trackId=Bass -p volume=0.75',
    ],
  },
  description: `Set the playback volume of a single track. Accepts a slider value 0..1 (linear UI fader); converts to dB using the same power curve the UI uses (+6 dB headroom at 1.0). Pass volume=0 to silence; the track stays in the scene.

WHEN TO USE: User asks for a specific level ("set bass to 60%", "turn the drums down", "make this track quieter"). For directional changes ("a bit quieter") query nothing — pick a sensible delta and apply.
WHEN NOT TO USE: To silence without remembering the prior level, use dsl_track_mute (faster to undo). For pan, use a future track-pan tool (none yet).
INPUTS: trackId="Bass" (name or engine id — required), volume=0.75 (0..1 inclusive — required).
OUTPUTS: success → { changes: { trackName, trackId, volume, volumeDb, persisted }, events: [track:volume-changed] } (persisted: the DB row the next open re-applies was written). Failure → { suggestion, changes.availableTracks } when the target doesn't resolve, or { error } when the value is out of range.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: {
        type: 'string',
        description:
          'Track selector — accepts engine track id, display name (e.g. "Kick"), or role (e.g. "kicks", "bass"). Resolved via findTrackBySelector with ambiguity clarification.',
      },
      volume: {
        type: 'number',
        description: 'Linear fader position from 0.0 (silent) to 1.0 (unity, +0 dB).',
      },
    },
    required: ['trackId', 'volume'],
  },
  async handler(params): Promise<OperationResult> {
    const trackId = params.trackId as string;
    const volume = Number(params.volume);

    if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
      return {
        success: false,
        action: 'track_volume',
        message: 'Invalid volume',
        error: `volume must be a number in [0, 1] — got ${params.volume}`,
        suggestion: 'Use a normalized fader value, e.g. 0.5 for half-volume, 1.0 for unity.',
      };
    }

    const check = await findTrackBySelector(trackId, 'track_volume');
    if (!check.ok) return check.errorResult;

    try {
      // Same curve the UI fader uses — keeps CLI/AI changes visually consistent
      // with what the user sees when they later tweak the slider.
      const { sliderToDb } = await import('../../shared/utils/volume-conversion');
      const volumeDb = sliderToDb(volume);
      const engine = await getSharedEngine();
      const result = await engine.setTrackVolume(check.trackId, volumeDb);
      if (!result.ok) {
        return {
          success: false,
          action: 'track_volume',
          message: `Failed to set volume on '${check.trackName}'`,
          error: result.error || 'Unknown error',
        };
      }
      return {
        success: true,
        action: 'track_volume',
        message: `'${check.trackName}' volume → ${(volume * 100).toFixed(0)}% (${volumeDb.toFixed(1)} dB)`,
        changes: {
          trackName: check.trackName,
          trackId: check.trackId,
          volume,
          volumeDb,
          persisted: persistMix(check.trackId, 'volume', volume),
        },
        events: [
          makeDomainEvent('track:volume-changed', {
            trackId: check.trackId,
            volume,
          }),
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_volume', message: 'Failed to set volume', error: msg };
    }
  },
};

export const dsl_track_pan: ToolDefinition = {
  name: 'dsl_track_pan',
  emits: ['track:pan-changed'],
  cli: {
    command: 'track pan',
    examples: [
      'sas track pan --track-id Bass --pan -0.5',
      'sas run dsl_track_pan -p trackId=Bass -p pan=0',
    ],
  },
  description: `Set the stereo pan position of a single track. -1 = hard left, 0 = center, +1 = hard right.

WHEN TO USE: User asks to pan a track ("pan the bass to the left", "center the kick"). Pan stays in the scene; non-destructive.
WHEN NOT TO USE: To silence a track, use dsl_track_mute. To change level, use dsl_track_volume.
INPUTS: trackId="Bass" (name or engine id — required), pan=-0.5 (-1..1 inclusive — required).
OUTPUTS: success → { changes: { trackName, trackId, pan, persisted }, events: [track:pan-changed] }. Failure → { suggestion, changes.availableTracks } when the target doesn't resolve, or { error } when the value is out of range.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: {
        type: 'string',
        description:
          'Track selector — accepts engine track id, display name (e.g. "Kick"), or role (e.g. "kicks", "bass"). Resolved via findTrackBySelector with ambiguity clarification.',
      },
      pan: {
        type: 'number',
        description: 'Pan position from -1 (hard left) to +1 (hard right). 0 = center.',
      },
    },
    required: ['trackId', 'pan'],
  },
  async handler(params): Promise<OperationResult> {
    const trackId = params.trackId as string;
    const pan = Number(params.pan);

    if (!Number.isFinite(pan) || pan < -1 || pan > 1) {
      return {
        success: false,
        action: 'track_pan',
        message: 'Invalid pan',
        error: `pan must be a number in [-1, 1] — got ${params.pan}`,
        suggestion: 'Use -1 for hard left, 0 for center, +1 for hard right.',
      };
    }

    const check = await findTrackBySelector(trackId, 'track_pan');
    if (!check.ok) return check.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setTrackPan(check.trackId, pan);
      if (!result.ok) {
        return {
          success: false,
          action: 'track_pan',
          message: `Failed to set pan on '${check.trackName}'`,
          error: result.error || 'Unknown error',
        };
      }
      return {
        success: true,
        action: 'track_pan',
        message: `'${check.trackName}' pan → ${pan.toFixed(2)}`,
        changes: { trackName: check.trackName, trackId: check.trackId, pan, persisted: persistMix(check.trackId, 'pan', pan) },
        events: [makeDomainEvent('track:pan-changed', { trackId: check.trackId, pan })],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_pan', message: 'Failed to set pan', error: msg };
    }
  },
};

export const dsl_track_rename: ToolDefinition = {
  name: 'dsl_track_rename',
  cli: {
    command: 'track rename',
    examples: [
      'sas track rename --track-id Bass --name "Sub Bass"',
      'sas run dsl_track_rename -p trackId=Bass -p name="Sub Bass"',
    ],
  },
  description: `Rename a single track. Display-only — engine_track_id stays stable so playback and routing are unaffected.

WHEN TO USE: User asks to rename a track ("rename Bass to Sub Bass", "call this one Pad").
WHEN NOT TO USE: To change role/instrument, use rack_set_instrument or dsl_track_create. To delete and recreate, use dsl_track_delete.
INPUTS: trackId="Bass" (name or engine id — required), name="Sub Bass" (new display name — required, non-empty).
OUTPUTS: success → { changes: { trackId, displayName }, events: [track:renamed] }.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'Track ID (current name or engine id)' },
      name: { type: 'string', description: 'New display name (non-empty)' },
    },
    required: ['trackId', 'name'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId:     { type: 'string', description: 'Engine track id (unchanged by rename).' },
      displayName: { type: 'string', description: 'New display name.' },
    },
    required: ['trackId', 'displayName'],
  },
  async handler(params): Promise<OperationResult> {
    const trackId = params.trackId as string;
    const newName = String(params.name ?? '').trim();
    if (newName.length === 0) {
      return {
        success: false,
        action: 'track_rename',
        message: 'Invalid name',
        error: 'name must be a non-empty string',
      };
    }
    const check = await findTrackBySelector(trackId, 'track_rename');
    if (!check.ok) return check.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setTrackName(check.trackId, newName);
      if (!result.ok) {
        return {
          success: false,
          action: 'track_rename',
          message: `Failed to rename '${check.trackName}'`,
          error: result.error || 'Unknown error',
        };
      }
      return {
        success: true,
        action: 'track_rename',
        message: `'${check.trackName}' → '${newName}'`,
        changes: { trackId: check.trackId, displayName: newName },
        events: [makeDomainEvent('track:renamed', { trackId: check.trackId, displayName: newName })],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'track_rename', message: 'Failed to rename', error: msg };
    }
  },
};

// ---------------------------------------------------------------------------
// track_set_output (Phase 4 — mirrors track:setOutputDevice)
// ---------------------------------------------------------------------------

export const track_set_output: ToolDefinition = {
  name: 'track_set_output',
  scope: 'scene',
  deferLoading: true,
  emits: ['track:output-changed'],
  cli: {
    command: 'track set-output',
    examples: [
      'sas run track_set_output -p track=Bass -p deviceId="External Interface"',
    ],
  },
  description: `Route a single track to a specific audio output device (per-track output routing, e.g. dual-deck DJ setups where one track feeds a different interface). Uses Tracktion Engine's per-track output routing — most setups never need this; the app-wide output pair is audio_apply_routing_config.

WHEN TO USE: "send the bass to the second interface", per-track hardware routing requests.
WHEN NOT TO USE: To change which channels everything plays on use audio_apply_routing_config; to change the app-wide output device use audio_set_output_device.
INPUTS: track="<selector>" (required — name, GUID, or engine id), deviceId="<string>" (required — id from audio_list_devices).
OUTPUTS: success → { changes: { track, trackId, deviceId } } and emits track:output-changed.
PREREQUISITES: project_bound, track_exists.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        description: 'Track selector: name, GUID, or engine id',
      },
      deviceId: {
        type: 'string',
        description: 'Output device id from audio_list_devices',
      },
    },
    required: ['track', 'deviceId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_set_output';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const deviceId = String(params.deviceId ?? '');
    if (!deviceId) {
      const remediation = mkRemediation('validation_failed', {
        reason: 'track_set_output requires a deviceId; the agent likely skipped device discovery.',
        fix: 'List the available audio output devices and pass one of their ids.',
        cli: 'sas audio devices',
        mcp: { tool: 'audio_list_devices', args: {} },
      });
      return {
        success: false,
        action,
        message: 'deviceId required',
        error: 'Missing deviceId',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const selector = String(params.track ?? '');
    const trackGate = await findTrackBySelector(selector, action);
    if (!trackGate.ok) return trackGate.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setTrackOutputDevice(trackGate.trackId, deviceId);
      if (!result.ok) {
        const remediation = mkRemediation('validation_failed', {
          reason: result.error ?? `Engine refused to route '${trackGate.trackName}' to '${deviceId}'.`,
          fix: 'Pass a deviceId from audio_list_devices.',
          cli: 'sas audio devices',
          mcp: { tool: 'audio_list_devices', args: {} },
        });
        return {
          success: false,
          action,
          message: `Failed to set output device for '${trackGate.trackName}'`,
          error: result.error || 'Unknown engine error',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      return {
        success: true,
        action,
        message: `Routed '${trackGate.trackName}' to output device '${deviceId}'`,
        changes: { track: trackGate.trackName, trackId: trackGate.trackId, deviceId },
        events: [
          makeDomainEvent('track:output-changed', {
            trackId: trackGate.trackId,
            deviceId,
          }),
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action,
        message: `Failed to set output device for '${selector}'`,
        error: msg,
      };
    }
  },
};

export const dsl_track_set_role: ToolDefinition = {
  name: 'dsl_track_set_role',
  emits: ['track:role-changed'],
  cli: {
    command: 'track set-role',
    examples: [
      'sas track set-role --track Bass --role 808s',
      'sas run dsl_track_set_role -p track="the pad" -p role=atmospheres',
    ],
  },
  description: `Change an existing track's musical ROLE ("make that track the bassline", "treat this as percussion"). The role re-keys preset categories (dsl_shuffle_preset picks from the new role's presets), steers MIDI-generation prompts, and re-stamps the transition classifier's layer family. MIDI and the current sound are untouched.

WHEN TO USE: The user wants a track's PURPOSE reclassified after creation. Roles are fixed vocabulary — pass one of the canonical plural tokens.
WHEN NOT TO USE: To change the SOUND, use dsl_shuffle_preset / dsl_set_preset (Surge) or shuffle_drum_sample / shuffle_instrument (samples). To rename the visible label, use dsl_track_rename.
INPUTS: track="Bass" (selector — name, GUID, or engine id), role="808s" (one of: ${LLM_PROMPT_ROLES.join(', ')}).
OUTPUTS: success → { changes: { track, trackId, role, previousRole, layerFamily } }. Failure → remediation (unknown track / non-generator track / invalid role).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        description: 'Track selector: display name, GUID, or engine track id.',
      },
      role: {
        type: 'string',
        enum: [...LLM_PROMPT_ROLES_TUPLE],
        description: 'Canonical role token (plural form), e.g. bass, kicks, pads, atmospheres.',
      },
    },
    required: ['track', 'role'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_track_set_role';
    const selector = String(params.track ?? '');
    const role = String(params.role ?? '');

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    // Belt on top of the schema enum — CLI/HTTP callers bypass Gemini's
    // schema, and the canonical-list error beats a generic validation one.
    if (!LLM_PROMPT_ROLES.includes(role as (typeof LLM_PROMPT_ROLES)[number])) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `"${role}" is not a canonical role.`,
        fix: `Pass one of: ${LLM_PROMPT_ROLES.join(', ')}.`,
      });
      return {
        success: false,
        action,
        message: `Unknown role "${role}"`,
        error: `unsupported role: ${role}`,
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }

    const trackGate = await findTrackBySelector(selector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    // Role lives on the generator-track row. Sample/audio (loop/stem) tracks
    // have no role column semantics — surface that instead of silently
    // no-opping (mirrors the sound-history tools' family gate).
    // The generator row was the retired music DB's (D-672); dsl_track_set_role is core-routed on a core project.
    throw new LegacyDatabaseRetiredError(`${action}: ${trackName} (${engineTrackId}) -> ${role}`);
  },
};

export const track_reorder: ToolDefinition = {
  name: 'track_reorder',
  deferLoading: true,
  cli: {
    command: 'track reorder',
    examples: [
      'sas run track_reorder --json-body \'{"tracks":["Kick","Snare","Hats","Bass"]}\'',
    ],
  },
  description: `Reorder track rows in the active scene's panels — "put the drums on top", "kick first, then snare". Cosmetic panel row order only (per-panel, persisted): playback, mixing, and the engine's internal order are untouched.

WHEN TO USE: The user wants the visual track list arranged differently.
WHEN NOT TO USE: This never moves tracks between scenes (scene_move_track) or changes what plays.
INPUTS: tracks=["Kick","Snare","Bass"] (2+ selectors in the desired top-to-bottom order; a PARTIAL list is fine — mentioned tracks go first in the given order, unmentioned tracks keep their relative order below).
OUTPUTS: success → { changes: { sceneId, panels: [{ pluginId, order }] } } (ordering is stored per owning panel). Failure → remediation (unknown/ambiguous selector, tracks from different scenes, legacy track with no owning panel).`,
  inputSchema: {
    type: 'object',
    properties: {
      tracks: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Track selectors (name, GUID, or engine id) in desired top-to-bottom order. Partial lists allowed.',
      },
    },
    required: ['tracks'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_reorder';
    const selectors = Array.isArray(params.tracks)
      ? (params.tracks as unknown[]).filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      : [];
    if (selectors.length < 2) {
      return {
        success: false,
        action,
        message: 'track_reorder needs at least two track selectors',
        error: 'too few tracks',
        suggestion: 'Pass tracks=["Kick","Snare",…] — the desired top-to-bottom order.',
      };
    }

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    // Resolve every selector through the canonical resolver — ambiguity and
    // not-found envelopes propagate per-selector so the agent knows WHICH
    // name failed.
    const resolved: Array<{ engineTrackId: string; trackName: string }> = [];
    for (const selector of selectors) {
      const gate = await findTrackBySelector(selector, action);
      if (!gate.ok) return gate.errorResult;
      resolved.push({ engineTrackId: gate.trackId, trackName: gate.trackName });
    }

    // The panel rows were the retired music DB's (D-672); track_reorder is core-routed on a core project.
    throw new LegacyDatabaseRetiredError(`${action}: ${resolved.map((r) => r.trackName).join(', ')}`);
  },
};

// -----------------------------------------------------------------------------
// Audio-clip editing (Tier-B 3) — trim / offset / cue reads on stems, loops,
// and texture tracks, via the shared audio-clip-edit-service (the same core
// the panels' PluginHost methods delegate to).
// -----------------------------------------------------------------------------

/** Resolve selector → audio-clip edit context (owning plugin's namespace). */
async function loadAudioClipCtx(
  selector: string,
  action: string,
): Promise<
  | {
      ok: true;
      ctx: import('../services/audio-clip-edit-service').AudioClipEditCtx;
      trackName: string;
    }
  | { ok: false; errorResult: OperationResult }
> {
  const projectGate = await requireProjectAsync(action);
  if (!projectGate.ok) return { ok: false, errorResult: projectGate.errorResult };
  const projectId = projectGate.project.id;
  const trackGate = await findTrackBySelector(selector, action);
  if (!trackGate.ok) return { ok: false, errorResult: trackGate.errorResult };
  const { trackId: engineTrackId, trackName } = trackGate;

  // The track's row was the retired music DB's (D-672); the audio-clip tools are core-routed on a core project.
  throw new LegacyDatabaseRetiredError(`${action}: ${trackName} (${engineTrackId}) in ${projectId}`);
}

export const track_audio_cues: ToolDefinition = {
  name: 'track_audio_cues',
  deferLoading: true,
  cli: {
    command: 'track audio-cues',
    examples: ['sas run track_audio_cues -p track="Stems 1"'],
  },
  description: `Read an audio track's clip-edit state: detected cue points (downbeat + beats + BPM, in the clip's own sample domain), the alignment offset, the raw/current file paths, and any committed trim window. The numbers track_audio_trim / track_audio_offset take.

WHEN TO USE: Before trimming or nudging — "trim to the first downbeat" reads downbeat_sample here first. Also for "where do the beats land on that stems track?".
WHEN NOT TO USE: MIDI tracks have no audio cues (use midi_read_notes). For library-sample metadata use search_samples.
INPUTS: track="Stems 1" (selector — name, GUID, or engine id).
OUTPUTS: success → { changes: { track, rawAudioFilePath, audioFilePath, offsetSamples, cuePoints: {sample_rate, detected_bpm, downbeat_sample, beats[]} | null, rawCuePoints, trimWindow } }. cuePoints=null when beat detection never ran. Failure → remediation (unknown track / not an audio-clip track).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector: display name, GUID, or engine track id.' },
    },
    required: ['track'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_audio_cues';
    const loaded = await loadAudioClipCtx(String(params.track ?? ''), action);
    if (!loaded.ok) return loaded.errorResult;
    const { readClipEditState } = await import('../services/audio-clip-edit-service');
    const state = readClipEditState(loaded.ctx);
    const beats = state.cuePoints?.beats.length ?? 0;
    return {
      success: true,
      action,
      message:
        state.rawAudioFilePath === null && state.audioFilePath === null
          ? `"${loaded.trackName}" carries no audio clip state yet`
          : `"${loaded.trackName}": ${beats} beat cue${beats === 1 ? '' : 's'}, offset ${state.offsetSamples} samples`,
      changes: { track: loaded.trackName, ...state },
    };
  },
};

export const track_audio_offset: ToolDefinition = {
  name: 'track_audio_offset',
  deferLoading: true,
  emits: ['track:audio-clip-changed'],
  cli: {
    command: 'track audio-offset',
    examples: ['sas run track_audio_offset -p track="Stems 1" -p offsetSamples=4410'],
  },
  description: `Nudge an audio track's clip alignment by setting its start offset in samples — "push it 10ms later", "nudge the stems track to land on the bar". Sample-perfect (engine sample-domain placement); the offset is quantized in the clip's own sample rate (see track_audio_cues).

WHEN TO USE: Aligning a stems/loops/texture clip against the loop grid. ms→samples: samples = ms/1000 × cuePoints.sample_rate (no cue points: the engine's sample rate).
WHEN NOT TO USE: To cut material off the clip use track_audio_trim. A negative offset plays the clip from position 0 with its first |offset| samples skipped (an engine older than S-475 plays it unskipped at 0).
INPUTS: track="Stems 1" (selector), offsetSamples=4410 (integer; negative = earlier, the head is skipped).
OUTPUTS: success → { changes: { track, offsetSamples, appliedSamples, changed } } (appliedSamples = the offset the engine actually applied: the signed value, or 0 for a negative offset the engine could not skip; changed=false when the offset was already there). Failure → remediation (unknown track / not audio-clip / bad integer).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector: display name, GUID, or engine track id.' },
      offsetSamples: {
        type: 'number',
        description: 'Integer sample offset (negative = earlier: the clip head is skipped).',
      },
    },
    required: ['track', 'offsetSamples'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_audio_offset';
    const loaded = await loadAudioClipCtx(String(params.track ?? ''), action);
    if (!loaded.ok) return loaded.errorResult;
    const offsetSamples = Number(params.offsetSamples);

    const { setAudioOffsetSamplesCore, AudioClipEditError } = await import(
      '../services/audio-clip-edit-service'
    );
    const engine = await getSharedEngine();
    try {
      const res = await setAudioOffsetSamplesCore(engine, loaded.ctx, offsetSamples);
      return {
        success: true,
        action,
        message: res.changed
          ? `Offset "${loaded.trackName}" to ${offsetSamples} samples (playing at ${res.appliedSamples})`
          : `"${loaded.trackName}" was already at ${offsetSamples} samples`,
        changes: {
          track: loaded.trackName,
          offsetSamples,
          appliedSamples: res.appliedSamples,
          changed: res.changed,
        },
        events: [
          makeDomainEvent('track:audio-clip-changed', {
            trackId: loaded.ctx.engineTrackId,
            kind: 'offset',
          }),
        ],
      };
    } catch (err) {
      if (err instanceof AudioClipEditError) {
        // S-472: only a VALIDATION failure is the caller's input. An engine failure (the offset was not
        // saved; the clip stays where it was) maps by its typed code through the one engine helper, so a
        // timeout says "verify first" and an unserved method is not advertised as retryable.
        const remediation =
          err.code === 'ENGINE'
            ? engineFailureRemediation(err.engineFailure ?? {}, {
                reason: err.message,
                fix: 'The offset was not saved and the clip stays where it was. Retry once the engine answers.',
              })
            : err.code === 'FILE_NOT_FOUND'
              ? mkRemediation('fs_path_invalid', { reason: err.message })
              : mkRemediation('unsupported_value', {
                  reason: err.message,
                  fix: 'Pass an integer offsetSamples (e.g. 4410 = 100ms at 44.1kHz).',
                });
        return {
          success: false,
          action,
          message: err.code === 'ENGINE' ? `Offset not applied to "${loaded.trackName}"` : `Cannot offset "${loaded.trackName}"`,
          error: err.message,
          suggestion: remediationToSuggestion(remediation),
          remediation,
        };
      }
      throw err;
    }
  },
};

export const track_audio_trim: ToolDefinition = {
  name: 'track_audio_trim',
  deferLoading: true,
  emits: ['track:audio-clip-changed'],
  cli: {
    command: 'track audio-trim',
    examples: [
      'sas run track_audio_trim -p track="Stems 1" -p startSample=88200 -p durationSamples=352800',
    ],
  },
  description: `Commit a trim on an audio track: slice [startSample, startSample+durationSamples) out of the RAW source into a new processed WAV and play that — "trim the intro off the stems track", "keep just the 4 bars from the first downbeat". The raw file is untouched, so a different trim can always be re-committed from the original; cue points shift into the new clip's coordinates; the clip re-seats at position 0 with the offset reset.

WHEN TO USE: Cutting an audio clip's bounds. Read track_audio_cues FIRST — "from the first downbeat" means startSample = cuePoints (raw) downbeat; bars→samples: bars × beatsPerBar × (60/bpm) × sample_rate.
WHEN NOT TO USE: MIDI tracks (midi_write_notes). Library samples not on a track (edit_sample). Alignment without cutting (track_audio_offset).
INPUTS: track="Stems 1" (selector), startSample=88200 (int ≥0, RAW-file domain), durationSamples=352800 (int >0).
OUTPUTS: success → { changes: { track, filePath, cuePoints, startSample, durationSamples } }. Failure → remediation (not audio-clip / no raw source / raw file missing / DSP or engine failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector: display name, GUID, or engine track id.' },
      startSample: {
        type: 'number',
        description: 'Trim start in the RAW file’s sample domain (integer ≥ 0).',
      },
      durationSamples: {
        type: 'number',
        description: 'Trim length in samples (integer > 0).',
      },
    },
    required: ['track', 'startSample', 'durationSamples'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_audio_trim';
    const loaded = await loadAudioClipCtx(String(params.track ?? ''), action);
    if (!loaded.ok) return loaded.errorResult;
    const startSample = Number(params.startSample);
    const durationSamples = Number(params.durationSamples);

    const { commitTrimWindowCore, AudioClipEditError } = await import(
      '../services/audio-clip-edit-service'
    );
    const engine = await getSharedEngine();
    const project = projectBindingService.getCurrentProject() as {
      projectPath?: string | null;
    } | null;
    try {
      const res = await commitTrimWindowCore(engine, loaded.ctx, startSample, durationSamples, {
        projectPath: project?.projectPath ?? null,
      });
      return {
        success: true,
        action,
        message: `Trimmed "${loaded.trackName}" to ${durationSamples} samples from ${startSample}`,
        changes: {
          track: loaded.trackName,
          filePath: res.filePath,
          cuePoints: res.cuePoints,
          startSample,
          durationSamples,
        },
        events: [
          makeDomainEvent('track:audio-clip-changed', {
            trackId: loaded.ctx.engineTrackId,
            kind: 'trim',
          }),
        ],
        nextSteps: [
          {
            description: 'Hear the trimmed clip in context',
            cli: 'sas run play_scene',
            mcp: { tool: 'play_scene', args: {} },
            priority: 'primary',
          },
          {
            description: 'Re-align it if the cut moved the groove',
            cli: `sas run track_audio_offset -p track="${loaded.trackName}" -p offsetSamples=0`,
            mcp: { tool: 'track_audio_offset', args: { track: loaded.trackName, offsetSamples: 0 } },
            priority: 'secondary',
          },
        ],
      };
    } catch (err) {
      if (err instanceof AudioClipEditError) {
        const category =
          err.code === 'FILE_NOT_FOUND'
            ? 'fs_path_invalid'
            : err.code === 'VALIDATION'
              ? 'unsupported_value'
              : 'engine_unreachable';
        const remediation = mkRemediation(category, {
          reason: err.message,
          ...(err.code === 'VALIDATION'
            ? { fix: 'Only stems/loops/texture tracks carry a raw source; check startSample/durationSamples are valid integers.' }
            : {}),
        });
        return {
          success: false,
          action,
          message: `Trim failed on "${loaded.trackName}"`,
          error: err.message,
          suggestion: remediationToSuggestion(remediation),
          remediation,
        };
      }
      throw err;
    }
  },
};

export const trackTools: ToolDefinition[] = [
  track_list_unowned,
  dsl_track_set_role,
  track_reorder,
  track_audio_cues,
  track_audio_offset,
  track_audio_trim,
  dsl_track_create,
  dsl_list_tracks,
  dsl_track_delete,
  dsl_track_mute,
  dsl_track_solo,
  dsl_track_volume,
  dsl_track_pan,
  dsl_track_rename,
  track_set_output,
];
