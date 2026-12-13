/**
 * Next-steps + remediation engine.
 *
 * Two responsibilities:
 *
 * 1. `suggestNextStepsFor(action, facts, params)` — given a tool name and
 *    its result `changes` payload (treated as `facts`), returns a list of
 *    suggested follow-up commands with the relevant IDs already substituted.
 *    Used by `ToolRegistry.execute()` as a post-handler hook so successful
 *    tool calls always teach the caller what to run next.
 *
 * 2. `mkRemediation(category, overrides?)` — canonical factory for
 *    structured failure remediation. Maps a `RemediationCategory` to its
 *    standard `reason`/`fix`/`cli` text, with overrides for context (e.g.
 *    inserting a specific scene name into the message). Replaces the legacy
 *    inline `suggestion: '…'` strings scattered across tool handlers.
 *
 * Adding a new tool's next-steps is a single REGISTRY entry:
 *
 *   scene_create: (f) => [
 *     { description: 'Compose tracks for this scene',
 *       cli: `sas run compose_scene --json '{"sceneId":"${f.sceneId}",...}'`,
 *       mcp: { tool: 'compose_scene', args: { sceneId: f.sceneId } },
 *       priority: 'primary' },
 *   ]
 */

import type { NextStep, Remediation, RemediationCategory } from '../../shared/types/tool-result';
import { REMEDIATION_STRINGS } from './remediation-strings';
import { METHOD_NOT_FOUND, RPC_TIMEOUT } from '../../audio-engine/bridge-interface';
import { DATABASE_FILE_REFUSED, DATABASE_FILE_REFUSED_FIX, DATABASE_FILE_REFUSED_MESSAGE } from './database-file-refused';
import { PLAY_CANCELLED, PLAY_CANCELLED_MESSAGE, playCancelledRemediation } from './play-cancelled';

type Facts = Record<string, unknown>;
type Params = Record<string, unknown>;
type SuggestFn = (facts: Facts, params: Params) => NextStep[];

/**
 * Per-tool next-steps registry. Keyed on the tool's `action` (registered
 * name). Returning `[]` is a valid signal "this tool has no useful follow-up";
 * not registering a tool is the same as not having any suggestions.
 *
 * The handler is given two bags:
 *   - `facts`: the tool's `result.changes` payload (e.g. `{ sceneId: '...' }`)
 *   - `params`: the original handler input (e.g. `{ name: 'Verse' }`)
 *
 * Both can be empty objects; defensive coding lives at the call site.
 */
const REGISTRY: Partial<Record<string, SuggestFn>> = {
  // ---------------------------------------------------------------------------
  // Project / status
  // ---------------------------------------------------------------------------

  project_get_status: (f) => {
    if (!f.bound) {
      return [
        {
          description: 'Create a new project (also binds it as active)',
          cli: 'sas run create_project -p name="My Set"',
          mcp: { tool: 'create_project', args: { name: 'My Set' } },
          priority: 'primary',
        },
        {
          description: 'List existing projects',
          cli: 'sas run list_projects',
          mcp: { tool: 'list_projects', args: {} },
          priority: 'secondary',
        },
      ];
    }
    const scenes = Array.isArray(f.scenes) ? (f.scenes as Array<{ id: string; name: string }>) : [];
    if (scenes.length === 0) {
      return [
        {
          description: 'Create your first scene',
          cli: 'sas scene create "Verse"',
          mcp: { tool: 'scene_create', args: { name: 'Verse' } },
          priority: 'primary',
        },
      ];
    }
    if (!f.activeSceneId) {
      const first = scenes[0];
      return [
        {
          description: `Activate scene '${first.name}'`,
          cli: `sas run scene_activate -p sceneId=${first.id}`,
          mcp: { tool: 'scene_activate', args: { sceneId: first.id } },
          priority: 'primary',
        },
        {
          description: 'List scenes',
          cli: 'sas scene list',
          mcp: { tool: 'scene_get_all', args: {} },
          priority: 'secondary',
        },
      ];
    }
    return [
      {
        description: 'View tracks in the active scene',
        cli: `sas scene tracks ${f.activeSceneId}`,
        mcp: { tool: 'scene_get_tracks', args: { sceneId: f.activeSceneId } },
        priority: 'primary',
      },
      {
        description: 'Compose tracks for the active scene',
        cli: `sas run compose_scene --json '{"sceneId":"${f.activeSceneId}","description":"<style>"}'`,
        mcp: { tool: 'compose_scene', args: { sceneId: f.activeSceneId } },
        priority: 'secondary',
      },
    ];
  },

  create_project: (f) => {
    const projectId = f.projectId as string | undefined;
    return [
      {
        description: 'Create your first scene in the new project',
        cli: 'sas scene create "Verse"',
        mcp: { tool: 'scene_create', args: { name: 'Verse' } },
        priority: 'primary',
      },
      {
        description: 'Compose a full scene from a description (AI batch)',
        cli: 'sas run compose_scene --json \'{"description":"lo-fi","sceneName":"Verse","tracks":[{"name":"Bass","role":"bass","prompt":"slow"}]}\'',
        mcp: {
          tool: 'compose_scene',
          args: { sceneName: 'Verse', description: 'lo-fi', tracks: [{ name: 'Bass', role: 'bass', prompt: 'slow' }] },
        },
        priority: 'secondary',
      },
      ...(projectId
        ? [
            {
              description: 'Confirm the new project is bound',
              cli: 'sas run project_get_status',
              mcp: { tool: 'project_get_status', args: {} },
              priority: 'secondary' as const,
            },
          ]
        : []),
    ];
  },

  list_projects: (f) => {
    const projects = Array.isArray(f.projects) ? (f.projects as Array<{ id: string; name: string }>) : [];
    if (projects.length === 0) {
      return [
        {
          description: 'Create your first project (also binds it as active)',
          cli: 'sas run create_project -p name="My Set"',
          mcp: { tool: 'create_project', args: { name: 'My Set' } },
          priority: 'primary',
        },
      ];
    }
    return [
      {
        description: 'Check current project binding status',
        cli: 'sas run project_get_status',
        mcp: { tool: 'project_get_status', args: {} },
        priority: 'primary',
      },
    ];
  },

  // ---------------------------------------------------------------------------
  // Scene operations
  // ---------------------------------------------------------------------------

  scene_create: (f) => {
    const sceneId = (f.sceneId ?? f.dbSceneId) as string | undefined;
    if (!sceneId) return [];
    return [
      {
        description: 'Activate this scene',
        cli: `sas run scene_activate -p sceneId=${sceneId}`,
        mcp: { tool: 'scene_activate', args: { sceneId } },
        priority: 'primary',
      },
      {
        description: 'Add a single instrument to this scene',
        cli: `sas run add_instrument --json '{"sceneId":"${sceneId}","role":"bass"}'`,
        mcp: { tool: 'add_instrument', args: { sceneId, role: 'bass' } },
        priority: 'primary',
      },
      {
        description: 'Compose tracks for this scene (AI batch)',
        cli: `sas run compose_scene --json '{"sceneId":"${sceneId}","description":"<style>"}'`,
        mcp: { tool: 'compose_scene', args: { sceneId } },
        priority: 'secondary',
      },
    ];
  },

  scene_activate: (f) => {
    const sceneId = (f.activatedId ?? f.activatedScene) as string | undefined;
    return [
      {
        description: 'Start playback',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
      ...(sceneId
        ? [
            {
              description: 'Compose tracks for this scene',
              cli: `sas run compose_scene --json '{"sceneId":"${sceneId}","description":"<style>"}'`,
              mcp: { tool: 'compose_scene', args: { sceneId } },
              priority: 'secondary' as const,
            },
          ]
        : []),
    ];
  },

  scene_get_all: (f) => {
    const scenes = Array.isArray(f.scenes) ? (f.scenes as Array<{ id: string; name: string }>) : [];
    if (scenes.length === 0) {
      return [
        {
          description: 'Create your first scene',
          cli: 'sas scene create "Verse"',
          mcp: { tool: 'scene_create', args: { name: 'Verse' } },
          priority: 'primary',
        },
      ];
    }
    const first = scenes[0];
    return [
      {
        description: `Activate '${first.name}'`,
        cli: `sas run scene_activate -p sceneId=${first.id}`,
        mcp: { tool: 'scene_activate', args: { sceneId: first.id } },
        priority: 'primary',
      },
      {
        description: `View tracks in '${first.name}'`,
        cli: `sas scene tracks ${first.id}`,
        mcp: { tool: 'scene_get_tracks', args: { sceneId: first.id } },
        priority: 'secondary',
      },
    ];
  },

  scene_get_tracks: (f) => {
    const sceneName = f.sceneName as string | undefined;
    const trackIds = Array.isArray(f.trackIds) ? (f.trackIds as string[]) : [];
    if (trackIds.length === 0 && sceneName) {
      return [
        {
          description: `Compose tracks for '${sceneName}'`,
          cli: `sas run compose_scene --json '{"sceneName":"${sceneName}","description":"<style>"}'`,
          mcp: { tool: 'compose_scene', args: { sceneName } },
          priority: 'primary',
        },
      ];
    }
    return [
      {
        description: 'Start playback',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
    ];
  },

  scene_delete: (f) => {
    const newActive = f.newActiveSceneId as string | undefined;
    if (newActive) {
      return [
        {
          description: 'Activate the now-current scene',
          cli: `sas run scene_activate -p sceneId=${newActive}`,
          mcp: { tool: 'scene_activate', args: { sceneId: newActive } },
          priority: 'primary',
        },
      ];
    }
    return [
      {
        description: 'Create a new scene',
        cli: 'sas scene create "Verse"',
        mcp: { tool: 'scene_create', args: { name: 'Verse' } },
        priority: 'primary',
      },
    ];
  },

  create_transition_scene: (f) => {
    const engineSceneId = (f.engineSceneId ?? f.sceneId) as string | undefined;
    // The Transition Designer tools resolve loop_sections rows — hand them
    // the DB UUID (changes.sceneId), not the engine id.
    const dbSceneId = (f.sceneId ?? f.engineSceneId) as string | undefined;
    if (!engineSceneId || !dbSceneId) return [];
    return [
      {
        description: 'Fill the transition: crossfade a from-scene track into its to-scene counterpart',
        cli: `sas run transition_add_crossfade -p transitionScene=${dbSceneId} -p originTrack=<fromTrack> -p targetTrack=<toTrack>`,
        mcp: { tool: 'transition_add_crossfade', args: { transitionScene: dbSceneId } },
        priority: 'primary',
      },
      {
        description: 'Fade a one-sided (orphan) track in or out across the transition',
        cli: `sas run transition_add_fade -p transitionScene=${dbSceneId} -p track=<track>`,
        mcp: { tool: 'transition_add_fade', args: { transitionScene: dbSceneId } },
        priority: 'secondary',
      },
      {
        description: 'Audition the transition on the scene deck (loop-a)',
        cli: `sas run play_scene -p sceneName=${engineSceneId}`,
        mcp: { tool: 'play_scene', args: { sceneName: engineSceneId } },
        priority: 'secondary',
      },
    ];
  },

  transition_add_crossfade: (f) => {
    const sceneId = f.transitionSceneId as string | undefined;
    if (!sceneId) return [];
    return [
      {
        description: 'Fade any leftover one-sided tracks in or out',
        cli: `sas run transition_add_fade -p transitionScene=${sceneId} -p track=<track>`,
        mcp: { tool: 'transition_add_fade', args: { transitionScene: sceneId } },
        priority: 'primary',
      },
      {
        description: 'Listen to the transition',
        cli: `sas run play_scene -p sceneId=${sceneId}`,
        mcp: { tool: 'play_scene', args: { sceneId } },
        priority: 'secondary',
      },
      {
        description: 'Render an audio preview of the transition',
        cli: `sas preview ${sceneId}`,
        mcp: { tool: 'sas_render_preview', args: { sceneId } },
        priority: 'secondary',
      },
    ];
  },

  transition_add_fade: (f) => {
    const sceneId = f.transitionSceneId as string | undefined;
    if (!sceneId) return [];
    return [
      {
        description: 'Listen to the transition',
        cli: `sas run play_scene -p sceneId=${sceneId}`,
        mcp: { tool: 'play_scene', args: { sceneId } },
        priority: 'primary',
      },
      {
        description: 'Render an audio preview of the transition',
        cli: `sas preview ${sceneId}`,
        mcp: { tool: 'sas_render_preview', args: { sceneId } },
        priority: 'secondary',
      },
      {
        description: 'Crossfade another pair of tracks',
        cli: `sas run transition_add_crossfade -p transitionScene=${sceneId} -p originTrack=<fromTrack> -p targetTrack=<toTrack>`,
        mcp: { tool: 'transition_add_crossfade', args: { transitionScene: sceneId } },
        priority: 'secondary',
      },
    ];
  },

  transition_remove: (f) => {
    const sceneId = f.transitionSceneId as string | undefined;
    if (!sceneId) return [];
    return [
      {
        description: 'Re-pair the freed source tracks with a new crossfade',
        cli: `sas run transition_add_crossfade -p transitionScene=${sceneId} -p originTrack=<fromTrack> -p targetTrack=<toTrack>`,
        mcp: { tool: 'transition_add_crossfade', args: { transitionScene: sceneId } },
        priority: 'primary',
      },
      {
        description: 'Inspect what remains in the transition',
        cli: `sas inspect scene --scene-id ${sceneId}`,
        mcp: { tool: 'sas_inspect_scene', args: { sceneId } },
        priority: 'secondary',
      },
    ];
  },

  // ---------------------------------------------------------------------------
  // Track operations
  // ---------------------------------------------------------------------------

  dsl_track_create: (f) => {
    const trackId = (f.trackId ?? f.id) as string | undefined;
    const sceneId = f.sceneId as string | undefined;
    if (!trackId) return [];
    return [
      {
        description: 'Generate MIDI for this track',
        cli: `sas run dsl_generate_midi --json '{"trackId":"${trackId}","prompt":"<style>"}'`,
        mcp: { tool: 'dsl_generate_midi', args: { trackId } },
        priority: 'primary',
      },
      {
        description: 'Set an instrument on this track',
        cli: `sas run rack_set_instrument --json '{"trackId":"${trackId}","preset":"<preset>"}'`,
        mcp: { tool: 'rack_set_instrument', args: { trackId } },
        priority: 'secondary',
      },
      ...(sceneId
        ? [
            {
              description: 'View all tracks in the scene',
              cli: `sas scene tracks ${sceneId}`,
              mcp: { tool: 'scene_get_tracks', args: { sceneId } },
              priority: 'secondary' as const,
            },
          ]
        : []),
    ];
  },

  // ---------------------------------------------------------------------------
  // MIDI generation
  // ---------------------------------------------------------------------------

  dsl_generate_midi: (f) => {
    const trackId = (f.trackId ?? f.trackGuid ?? f.id) as string | undefined;
    const steps: NextStep[] = [
      {
        description: 'Start playback to hear the new MIDI',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
    ];
    if (trackId) {
      steps.push({
        description: 'Add effects to this track',
        cli: `sas run rack_apply_random_fx -p trackId=${trackId}`,
        mcp: { tool: 'rack_apply_random_fx', args: { trackId } },
        priority: 'secondary',
      });
      steps.push({
        description: 'Shuffle the preset for this track',
        cli: `sas run dsl_shuffle_preset -p track=${trackId}`,
        mcp: { tool: 'dsl_shuffle_preset', args: { track: trackId } },
        priority: 'secondary',
      });
    }
    return steps;
  },

  dsl_generate_drums: (f) => {
    const trackId = (f.trackId ?? f.trackGuid ?? f.id) as string | undefined;
    const steps: NextStep[] = [
      {
        description: 'Start playback to hear the new drums',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
    ];
    if (trackId) {
      steps.push({
        description: 'Shuffle to a different drum kit',
        cli: `sas run dsl_shuffle_preset -p track=${trackId}`,
        mcp: { tool: 'dsl_shuffle_preset', args: { track: trackId } },
        priority: 'secondary',
      });
    }
    return steps;
  },

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------

  dsl_play: () => [
    {
      description: 'Stop playback',
      cli: 'sas run dsl_stop',
      mcp: { tool: 'dsl_stop', args: {} },
      priority: 'primary',
    },
  ],

  // ---------------------------------------------------------------------------
  // Workflow / composite
  // ---------------------------------------------------------------------------

  compose_scene: (f) => {
    const sceneId = (f.sceneId ?? f.dbSceneId) as string | undefined;
    return [
      {
        description: 'Start playback',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
      ...(sceneId
        ? [
            {
              description: 'View tracks in this scene',
              cli: `sas scene tracks ${sceneId}`,
              mcp: { tool: 'scene_get_tracks', args: { sceneId } },
              priority: 'secondary' as const,
            },
          ]
        : []),
    ];
  },

  create_transition: (f) => {
    const destSceneId = (f.toSceneId ?? f.destinationSceneId) as string | undefined;
    if (destSceneId) {
      return [
        {
          description: 'Play the destination scene',
          cli: `sas run play_scene -p sceneId=${destSceneId}`,
          mcp: { tool: 'play_scene', args: { sceneId: destSceneId } },
          priority: 'primary',
        },
      ];
    }
    return [
      {
        description: 'Start playback to hear the transition',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
    ];
  },

  // ---------------------------------------------------------------------------
  // Phase 5: plan-as-artifact loop
  // ---------------------------------------------------------------------------

  sas_create_plan: (f) => {
    const plan = f.plan as { id?: string } | undefined;
    if (!plan?.id) return [];
    return [
      {
        description: 'Validate the plan before applying',
        cli: 'sas validate <plan-file>',
        mcp: { tool: 'sas_validate_plan', args: { plan } },
        priority: 'primary',
      },
      {
        description: 'Apply the plan (auto-checkpoints pre-apply)',
        cli: 'sas apply <plan-file>',
        mcp: { tool: 'sas_apply_plan', args: { plan } },
        priority: 'secondary',
      },
    ];
  },

  sas_validate_plan: (f) => {
    const v = f.validation as { valid?: boolean } | undefined;
    if (v?.valid === false) {
      return [
        {
          description: 'Fix the validation errors then re-validate',
          cli: 'sas validate <plan-file>',
          mcp: { tool: 'sas_validate_plan', args: {} },
          priority: 'primary',
        },
      ];
    }
    return [
      {
        description: 'Apply the validated plan',
        cli: 'sas apply <plan-file>',
        mcp: { tool: 'sas_apply_plan', args: {} },
        priority: 'primary',
      },
    ];
  },

  sas_apply_plan: (f) => {
    const apply = f.apply as { checkpoint?: string } | undefined;
    const steps: NextStep[] = [
      {
        description: 'Preview the result',
        cli: 'sas preview <sceneId>',
        mcp: { tool: 'sas_render_preview', args: {} },
        priority: 'primary',
      },
    ];
    if (apply?.checkpoint) {
      steps.push({
        description: `Undo this apply (restore '${apply.checkpoint}')`,
        cli: `sas history undo ${apply.checkpoint}`,
        mcp: { tool: 'sas_history_undo', args: { name: apply.checkpoint } },
        priority: 'secondary',
      });
    }
    return steps;
  },

  sas_render_preview: (f) => {
    const sceneId = f.sceneId as string | undefined;
    return [
      {
        description: 'Inspect this scene to understand its state',
        cli: sceneId ? `sas inspect scene ${sceneId}` : 'sas inspect scene',
        mcp: { tool: 'sas_inspect_scene', args: sceneId ? { sceneId } : {} },
        priority: 'primary',
      },
    ];
  },

  sas_history_checkpoint: () => [
    {
      description: 'Apply your next plan with this checkpoint as the rollback point',
      cli: 'sas apply <plan-file>',
      mcp: { tool: 'sas_apply_plan', args: {} },
      priority: 'primary',
    },
  ],

  sas_history_undo: () => [
    {
      description: 'Inspect the project to see the restored state',
      cli: 'sas inspect project',
      mcp: { tool: 'sas_inspect_project', args: {} },
      priority: 'primary',
    },
  ],

  sas_inspect_project: () => [
    {
      description: 'Build a plan to act on the inspected state',
      cli: 'sas plan "<intent>"',
      mcp: { tool: 'sas_create_plan', args: { intent: '<intent>' } },
      priority: 'primary',
    },
  ],

  generate_track: (f) => {
    const trackId = f.trackId as string | undefined;
    const steps: NextStep[] = [
      {
        description: 'Start playback to hear the new track',
        cli: 'sas run dsl_play',
        mcp: { tool: 'dsl_play', args: {} },
        priority: 'primary',
      },
    ];
    if (trackId) {
      steps.push({
        description: 'Tweak the generated MIDI for this track',
        cli: `sas run dsl_generate_midi --json '{"trackGuid":"${trackId}","prompt":"<edit>"}'`,
        mcp: { tool: 'dsl_generate_midi', args: { trackGuid: trackId } },
        priority: 'secondary',
      });
    }
    return steps;
  },
};

/**
 * Look up suggested next-steps for a tool result. Returns `undefined` when
 * the tool has no registered suggestions (NOT `[]` — that's a deliberate
 * "no suggestions" signal which the caller should still set on the result).
 */
export function suggestNextStepsFor(
  action: string,
  facts: Facts,
  params: Params
): NextStep[] | undefined {
  const fn = REGISTRY[action];
  if (!fn) return undefined;
  const result = fn(facts, params);
  return result.length > 0 ? result : undefined;
}

// ---------------------------------------------------------------------------
// Remediation factory
// ---------------------------------------------------------------------------

/**
 * Build a structured `Remediation` from the canonical taxonomy. Any field
 * passed in `overrides` replaces the canonical version — used to inject
 * tool-specific context (e.g. "Scene 'Verse' has no tracks" instead of the
 * generic "No active scene").
 *
 * Strings live in `remediation-strings.ts` so future i18n / per-surface
 * adjustments swap one file without touching this factory.
 */
export function mkRemediation(
  category: RemediationCategory,
  overrides?: Partial<Omit<Remediation, 'category'>>
): Remediation {
  const base = REMEDIATION_STRINGS[category];
  return { category, ...base, ...overrides };
}

/** The engine's "this build does not serve the method" codes (a -32601, or an early answer). */
const ENGINE_FEATURE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([METHOD_NOT_FOUND, 'NOT_AVAILABLE']);

/** What `engineFailureRemediation` reads from a failed call: a `BridgeResult`, a tool result, or a thrown error. */
interface EngineFailureFields {
  error?: unknown;
  errorCode?: unknown;
  retryable?: unknown;
  message?: unknown;
}

function engineFailureFields(failure: unknown): { error: string | undefined; errorCode: string | undefined; retryable: boolean | undefined } {
  if (failure === null || typeof failure !== 'object') {
    return { error: typeof failure === 'string' ? failure : undefined, errorCode: undefined, retryable: undefined };
  }
  const f = failure as EngineFailureFields;
  const error = typeof f.error === 'string' ? f.error : typeof f.message === 'string' ? f.message : undefined;
  return {
    error,
    errorCode: typeof f.errorCode === 'string' ? f.errorCode : undefined,
    retryable: typeof f.retryable === 'boolean' ? f.retryable : undefined,
  };
}

/**
 * S-468 H4 (L5 audit §0.7): the ONE mapping from a failed engine call to the agent's remediation,
 * decided by the structural `errorCode`, never by the message text.
 *  - METHOD_NOT_FOUND / NOT_AVAILABLE: this engine build does not serve the method. Permanent, so
 *    `engine_feature_unavailable` with `retryable:false` (the old `engine_unreachable, retryable:true`
 *    sent agents into a retry loop that could never succeed).
 *  - RPC_TIMEOUT: the call may already have applied. `engine_unreachable`, `retryable:false`, and the
 *    fix says to verify the state before re-issuing (a blind retry of a mutation can double-apply).
 *  - another typed code: the engine answered and refused. `retryable` follows the engine's own flag,
 *    else true (busy refusals and plugin loads clear).
 *  - no code (a transport fault: not connected, socket dropped, a throw): `engine_unreachable`,
 *    `retryable:true`.
 * Accepts a failed `BridgeResult`, any `{ error?, errorCode?, retryable? }`, or a thrown Error (an
 * `RpcTimeoutError` carries `errorCode`). `overrides.reason` replaces the reason in every case;
 * `overrides.fix` applies only to the transport and refusal cases, so a caller's "retry once the
 * engine answers" never contradicts a permanent failure.
 */
export function engineFailureRemediation(
  failure: unknown,
  overrides?: { reason?: string; fix?: string }
): Remediation {
  const { error, errorCode, retryable } = engineFailureFields(failure);
  const reason = overrides?.reason ?? (error ? `The engine answered: ${error}` : undefined);
  if (errorCode !== undefined && ENGINE_FEATURE_UNAVAILABLE_CODES.has(errorCode)) {
    return mkRemediation('engine_feature_unavailable', { ...(reason ? { reason } : {}), retryable: false });
  }
  // S-472 (doc 12 §3.1 H5): the typed refusals of the new engine core that already have an agent category.
  // The legacy engine never sends them; a legacy failure maps exactly as before.
  if (errorCode === 'SEQ_CONFLICT') {
    return mkRemediation('concurrent_mutation_rejected', { ...(reason ? { reason } : {}), retryable: true });
  }
  if (errorCode === 'INVALID_PARAMS') {
    return mkRemediation('validation_failed', { ...(reason ? { reason } : {}), retryable: false });
  }
  // S-747 (core S-743): a database file where audio is expected; the same file is refused again on any retry
  if (errorCode === DATABASE_FILE_REFUSED) {
    return mkRemediation('validation_failed', { reason: overrides?.reason ?? DATABASE_FILE_REFUSED_MESSAGE, fix: DATABASE_FILE_REFUSED_FIX, retryable: false });
  }
  // S-761 (core S-716): a held arrangement play cancelled (a change, a Stop, another play): play again only if the
  // user still wants it, never an automatic retry (red team F3), whatever the core's flag says
  if (errorCode === PLAY_CANCELLED) {
    return playCancelledRemediation(overrides?.reason ?? PLAY_CANCELLED_MESSAGE);
  }
  if (errorCode === 'NO_PROJECT') {
    return mkRemediation('no_project_bound', { ...(reason ? { reason } : {}) });
  }
  if (errorCode === RPC_TIMEOUT) {
    return mkRemediation('engine_unreachable', {
      ...(reason ? { reason } : {}),
      fix:
        'The engine did not answer in time, so the change may already have been applied. Check the current state ' +
        '(read it back) before you re-issue the call; re-issuing blindly can apply it twice.',
      retryable: false,
    });
  }
  return mkRemediation('engine_unreachable', {
    ...(reason ? { reason } : {}),
    ...(overrides?.fix ? { fix: overrides.fix } : {}),
    retryable: errorCode !== undefined && retryable !== undefined ? retryable : true,
  });
}

/**
 * Convenience: build the legacy `suggestion: string` from a `Remediation`,
 * for back-compat with the deprecated string field. Used by handlers that
 * want both the structured `remediation` and a string mirror in one call.
 */
export function remediationToSuggestion(r: Remediation): string {
  if (r.cli) return `${r.fix} Try: ${r.cli}`;
  return r.fix;
}
