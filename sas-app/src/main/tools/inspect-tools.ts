/**
 * Inspection tools — broad, read-only views of project / scene /
 * track / clip / history / render-cache state.
 *
 * Anthropic guidance: separate inspection tools from mutation tools.
 * Inspection can be broad ("dump everything you might need"); mutation
 * must be narrow + validated. These tools are the "broad" half.
 *
 * Naming: `sas_inspect_<resource>` — single tool per resource class so
 * agents discover via the registry rather than a single overloaded
 * dispatch tool.
 *
 * Output is structured JSON with semantic field names (resolves UUIDs
 * to names per the Phase 5 plan §Standard envelope additions).
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { gatherCurrentState } from '../services/prerequisite-graph';
import { listCheckpoints } from '../services/checkpoint-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { requireProjectAsync, requireActiveSceneAsync, findSceneBySelector, findTrackBySelector } from './lib/prerequisites';
import { getSceneTimeSignature, dbSceneIdFromAnyId } from '../services/scene-service';
import { coreScenes } from '../services/core-document';
import { isCoreProjectOpen } from '../services/core-project-state';
import { activeCoreDocument } from '../services/core-document-runtime';
import { coreCurrentState, coreMusicalContext } from '../services/core-dto-adapter';
import { coreUnsupportedResult } from './lib/resolver-source';

// ---------------------------------------------------------------------------
// sas_inspect_project
// ---------------------------------------------------------------------------

export const sas_inspect_project: ToolDefinition = {
  name: 'sas_inspect_project',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'inspect project',
    examples: ['sas inspect project', 'sas --json inspect project'],
  },
  description: `Read-only snapshot of the current project: scenes, track roster,
musical context, render-cache freshness, recent checkpoints. Returns structured
JSON the agent reads before deciding what to mutate. Includes nothing if no
project is bound.

WHEN TO USE: First call of any agent session, or whenever the agent needs to
re-orient. Cheap (one round-trip to engine). Use the include filter to keep
the response token-efficient — most workflows only need the scene + track summary.
WHEN NOT TO USE: For mutating anything. This is read-only; pair with sas_create_plan + sas_apply_plan.
INPUTS: include="tracks,scenes,musical_context,renders,history" (string[], optional, default=all).
OUTPUTS: { changes: { project, scenes[], tracks[], musical_context, renders, history }, message }`,
  inputSchema: {
    type: 'object',
    properties: {
      include: {
        type: 'array',
        description: "Subsections to include. Default: all of 'scenes', 'tracks', 'musical_context', 'renders', 'history'.",
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const include = (params.include as string[] | undefined) ?? [
      'scenes',
      'tracks',
      'musical_context',
      'renders',
      'history',
    ];

    // S-485 (doc 12 §2.3): a core project is inspected from its document.
    if (isCoreProjectOpen()) return inspectCoreProject(include);

    const projectCheck = await requireProjectAsync('sas_inspect_project');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const project = projectCheck.project;

    const state = await gatherCurrentState();
    const out: Record<string, unknown> = {
      project: {
        id: project.id,
        name: project.name,
        activeSceneId: project.activeSceneId ?? null,
      },
    };

    if (include.includes('scenes')) {
      out.scenes = state.scenes ?? [];
    }
    if (include.includes('tracks')) {
      out.tracks = state.tracks ?? [];
    }
    if (include.includes('musical_context')) {
      out.musical_context = await readMusicalContext(project.activeSceneId);
    }
    if (include.includes('history')) {
      out.history = listCheckpoints({ limit: 10 });
    }
    if (include.includes('renders')) {
      out.renders = []; // Render-cache index is not yet a public surface; placeholder for Commit C wiring.
    }

    return {
      success: true,
      action: 'sas_inspect_project',
      message: `Inspected project '${project.name}' (${(state.scenes ?? []).length} scenes, ${(state.tracks ?? []).length} tracks)`,
      changes: out,
    };
  },
};

/**
 * `sas_inspect_project` on a core project (the store's document). History is empty: the app's checkpoints are off on
 * core projects (doc 12 §2.4; §6 Q5), and the core's own `intent.log` is S4's `project_intent_log`.
 */
function inspectCoreProject(include: readonly string[]): OperationResult {
  const a = activeCoreDocument();
  if (!a) {
    return {
      success: false,
      action: 'sas_inspect_project',
      message: 'The project document is not loaded yet.',
      error: 'The project document is not loaded yet.',
      suggestion: 'Retry in a moment; if it persists, reopen the project.',
    };
  }
  // One document for every field (red team N6): no second read of the store.
  const state = coreCurrentState(a.doc, { id: a.state.id, name: a.doc.project.name });
  const out: Record<string, unknown> = {
    project: {
      id: a.state.id,
      name: a.doc.project.name,
      activeSceneId: a.doc.session.decks['loop-a'].activeSceneId,
      kind: 'core',
      seq: a.doc.seq,
      readOnly: a.state.readOnly,
    },
  };
  // The state above has the id in place of the name.
  if (include.includes('scenes')) out.scenes = coreScenes(a.doc.project).map(({ scene }) => ({ id: scene.id, name: scene.name }));
  if (include.includes('tracks')) out.tracks = state.tracks;
  if (include.includes('musical_context')) out.musical_context = coreMusicalContext(a.doc);
  if (include.includes('history')) out.history = [];
  if (include.includes('renders')) out.renders = [];
  return {
    success: true,
    action: 'sas_inspect_project',
    message: `Inspected project '${a.doc.project.name}' (${state.scenes.length} scenes, ${state.tracks.length} tracks)`,
    changes: out,
  };
}

// ---------------------------------------------------------------------------
// sas_inspect_scene
// ---------------------------------------------------------------------------

export const sas_inspect_scene: ToolDefinition = {
  name: 'sas_inspect_scene',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'inspect scene',
    examples: [
      'sas inspect scene --current',
      'sas inspect scene --scene-id s-abc',
    ],
  },
  description: `Read-only snapshot of one scene: name, length in bars, time
signature, key/mode/BPM, track roster with roles, chord progression,
render-cache state. Returns structured JSON. TRANSITION scenes additionally get a 'transition' block:
{ from, to, key, bars, designerStatus, crossfades[], fades[], pools }. The
from and to values are scene IDs. Pools list each endpoint's pairable tracks per family (synth/drum/instrument/loops) with
used=true on sources already consumed. When designerStatus is 'unavailable',
crossfades, fades and pools are omitted. Otherwise this is the agent's "what can I still
pair" surface for transition_add_crossfade / transition_add_fade.

WHEN TO USE: Before reasoning about mutating one scene (revise, transition).
Cheaper than inspect_project when you only need one scene's detail. ALWAYS
call this on the transition scene before transition_add_crossfade to see the
pools and existing pairs.
INPUTS: sceneId (string, optional — defaults to active scene), current (boolean, optional, default=false).
OUTPUTS: { changes: { scene, tracks[], musical_context, transition? } }`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene id or name; defaults to the active scene' },
      current: { type: 'boolean', description: 'Use the active scene (alias for omitting sceneId)' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    // S-485: served from the document in S4; until then refused clearly rather than read from the engine and DB.
    if (isCoreProjectOpen()) return coreUnsupportedResult('sas_inspect_scene');
    const sceneCheck = await requireActiveSceneAsync('sas_inspect_scene');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const targetSelector = (params.sceneId as string | undefined) ?? sceneCheck.sceneId;
    const resolved = await findSceneBySelector(targetSelector, 'sas_inspect_scene');
    if (!resolved.ok) return resolved.errorResult;

    const engine = await getSharedEngine();
    const sceneInfo = await engine.getSceneInfo(resolved.sceneId);
    if (!sceneInfo.ok || !sceneInfo.data) {
      return {
        success: false,
        action: 'sas_inspect_scene',
        message: 'Failed to query scene from engine',
        error: sceneInfo.error ?? 'unknown engine error',
      };
    }

    const trackList = await engine.getTrackList();
    const tracksInScene = trackList.ok && trackList.data
      ? trackList.data.filter((t) => sceneInfo.data!.trackIds.includes(t.id)).map((t) => ({
          id: t.id,
          name: t.name,
          muted: t.muted,
          solo: t.solo,
        }))
      : [];

    const musicalContext = await readMusicalContext(resolved.sceneId);

    // Per-scene meter (Migration 078). Best-effort: '4/4' when the scene has
    // no DB row link (legacy engine-only scenes).
    let timeSignature = '4/4';
    try {
      const projectIdForTs = projectBindingService.getCurrentProject()?.id;
      const tsDbSceneId = projectIdForTs
        ? resolved.dbSceneId ?? dbSceneIdFromAnyId(resolved.sceneId, projectIdForTs)
        : null;
      if (tsDbSceneId) {
        const tsResult = getSceneTimeSignature(tsDbSceneId);
        if (tsResult.success && tsResult.timeSignature) timeSignature = tsResult.timeSignature;
      }
    } catch {
      // keep '4/4'
    }

    // S-374: the scene's level (0 dB when unset or the scene has no DB row) — D-167: the level it plays
    // at, i.e. its card's fader, which includes a legacy arrangement scene gain when it still has one.
    // The stored level was the retired music DB's (D-672), whose read threw and kept 0; sas_inspect_scene is core-routed
    // on a core project, where the document holds the level.
    const levelDb = 0;
    const legacyArrangementGainDb: number | null = null;

    // Transition enrichment (Phase T): when the scene is a transition, attach
    // the designer surface — from/to, existing crossfades/fades, and the
    // per-family pairing pools with used-once flags. This is the agent's
    // "what can I still pair" read before transition_add_crossfade/_fade.
    // The designer surface was the retired music DB's (D-672), whose read threw and was skipped (best-effort).
    const transitionBlock: Record<string, unknown> | undefined = undefined;

    return {
      success: true,
      action: 'sas_inspect_scene',
      message: `Inspected scene '${resolved.sceneName}' (${tracksInScene.length} tracks)${transitionBlock ? ' — transition scene' : ''}`,
      changes: {
        scene: {
          id: resolved.sceneId,
          name: resolved.sceneName,
          muted: sceneInfo.data.muted,
          solo: sceneInfo.data.solo,
          timeSignature,
          levelDb, // S-374: the whole scene's level (0 = unity)
          // D-167: an older Match gain still in the arrangement (heard there only), part of levelDb.
          ...(legacyArrangementGainDb !== null ? { legacyArrangementGainDb } : {}),
        },
        tracks: tracksInScene,
        musical_context: musicalContext,
        ...(transitionBlock ? { transition: transitionBlock } : {}),
      },
    };
  },
};

// ---------------------------------------------------------------------------
// sas_inspect_track
// ---------------------------------------------------------------------------

export const sas_inspect_track: ToolDefinition = {
  name: 'sas_inspect_track',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'inspect track',
    examples: ['sas inspect track t-abc', 'sas inspect track Bass'],
  },
  description: `Read-only snapshot of one track: name, role, mute/solo/volume/pan,
loaded plugins, MIDI clip summary. Use before revise_track to ground the
direction in the track's current state.

INPUTS: trackId (string, required — engine id, name, or partial name).
OUTPUTS: { changes: { track, plugins[], clips[] } }`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', aliases: ['trackGuid', 'track'], description: 'Engine track id, name, or partial name (also accepts `trackGuid` / `track`)' },
    },
    required: ['trackId'],
  },
  async handler(params): Promise<OperationResult> {
    if (isCoreProjectOpen()) return coreUnsupportedResult('sas_inspect_track');
    const trackCheck = await findTrackBySelector(
      params.trackId as string,
      'sas_inspect_track'
    );
    if (!trackCheck.ok) return trackCheck.errorResult;

    const engine = await getSharedEngine();
    const info = await engine.getTrackInfo(trackCheck.trackId);
    if (!info.ok || !info.data) {
      return {
        success: false,
        action: 'sas_inspect_track',
        message: 'Failed to query track',
        error: info.error ?? 'unknown engine error',
      };
    }

    return {
      success: true,
      action: 'sas_inspect_track',
      message: `Inspected track '${trackCheck.trackName}'`,
      changes: {
        track: {
          id: info.data.id,
          name: info.data.name,
          muted: info.data.muted,
          solo: info.data.solo,
          volume: info.data.volume,
          pan: info.data.pan,
        },
        // Plugin + clip details are deferred to Commit C composites which
        // know how to summarize them token-efficiently.
        plugins: [],
        clips: [],
      },
    };
  },
};

// ---------------------------------------------------------------------------
// sas_inspect_history
// ---------------------------------------------------------------------------

export const sas_inspect_history: ToolDefinition = {
  name: 'sas_inspect_history',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'inspect history',
    examples: ['sas inspect history --limit 5'],
  },
  description: `List recent checkpoints (auto-created during apply, or explicit).
Each entry includes name, timestamp, source, optional source_plan_id.
On a project made with the new engine: its one undo history instead (the undo steps newest first, then redo; max 16 per side).

INPUTS: limit (number, optional, default=10, max=500).
OUTPUTS: { changes: { history: [{ id, name, created_at, created_by, expires_at, source_plan_id?, notes? }] } }`,
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: 'Maximum entries to return (default 10)' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sas_inspect_history');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const limit = (params.limit as number | undefined) ?? 10;
    const history = listCheckpoints({ limit });
    return {
      success: true,
      action: 'sas_inspect_history',
      message: `Found ${history.length} checkpoint(s)`,
      changes: { history },
    };
  },
};

// ---------------------------------------------------------------------------
// sas_inspect_project_summary
// ---------------------------------------------------------------------------

export const sas_inspect_project_summary: ToolDefinition = {
  name: 'sas_inspect_project_summary',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'inspect project-summary',
    examples: ['sas inspect project-summary', 'sas --json inspect project-summary'],
  },
  description: `Per-scene metadata snapshot of the entire project in one call. Returns an array of { sceneId, name, sceneType, position, bpm, key, mode, durationBars, trackCount, roleDistribution, hasTransitionTo[] } for every scene (sceneType 'transition' = a transition-as-scene bridging hasTransitionTo's source→target). Cheap (3 SQL queries) and agent-friendly: avoids N round-trips of sas_inspect_scene when the agent is reasoning across scenes (setlist planning, style transfer, key-compatibility surveys).

WHEN TO USE: Before any cross-scene workflow — building a setlist, suggesting which scene to revise next, surveying the project for the user, finding scenes that share a key. Pair with sas_inspect_scene only when you need a single scene's full detail (chord progression, individual track names, etc).
WHEN NOT TO USE: For one scene's deep inspection, use sas_inspect_scene. For a single scene's tracks, use scene_get_tracks.
INPUTS: none.
OUTPUTS: { changes: { scenes: SceneSummaryRecord[] } } with one record per scene in the active project, ordered by position.`,
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
  async handler(): Promise<OperationResult> {
    if (isCoreProjectOpen()) return coreUnsupportedResult('sas_inspect_project_summary');
    const projectCheck = await requireProjectAsync('sas_inspect_project_summary');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const project = projectCheck.project;
    // BoundProject from prerequisites.ts is intentionally minimal — fetch
    // tempo via the binding service for the per-scene records below.
    const richProject = projectBindingService.getCurrentProject();
    const projectTempo: number | null = richProject?.tempo ?? null;

    // The summary's rows were the retired music DB's (D-672). On a core project this tool answers coreUnsupportedResult.
    throw new LegacyDatabaseRetiredError(`sas_inspect_project_summary: ${project.id} (tempo ${projectTempo ?? 'unset'})`);
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function readMusicalContext(sceneId: string | null | undefined): Promise<{
  key: string | null;
  bpm: number | null;
  chord_progression: string | null;
}> {
  const project = projectBindingService.getCurrentProject();
  if (!sceneId || !project) {
    return { key: null, bpm: project?.tempo ?? null, chord_progression: null };
  }
  // The scene's musical context was read from the retired music DB (D-672) first, which threw into this fallback.
  return { key: null, bpm: project.tempo ?? null, chord_progression: null };
}

// Aggregate export ---------------------------------------------------------

export const inspectTools: ToolDefinition[] = [
  sas_inspect_project,
  sas_inspect_project_summary,
  sas_inspect_scene,
  sas_inspect_track,
  sas_inspect_history,
];
