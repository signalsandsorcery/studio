/**
 * compose_scene tool — registry-facing wrapper for the compose-scene workflow.
 *
 * Translates agent-facing inputs (one `description` + optional tracks hint)
 * into the workflow's strict ComposeSceneInput shape. For v1 the tracks
 * are provided explicitly; a later version may call an LLM planner to
 * derive them from the description.
 */

import type { ToolDefinition, OperationResult } from '../../shared/types/tool-registry.types';
import { runComposeScene, type ComposeTrackSpec, ALLOWED_SCENE_BARS } from './compose-scene';
import { ALLOWED_TIME_SIGNATURES } from '../../shared/utils/time-signature';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { startAsyncJob } from '../services/async-job-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

export const composeSceneTool: ToolDefinition = {
  name: 'compose_scene',
  cli: {
    command: 'scene compose',
    examples: [
      `sas run compose_scene --json-body '{"description":"lo-fi","sceneName":"Verse","barLength":4,"tracks":[{"name":"Bass","role":"bass"},{"name":"Kick","role":"kicks"}]}'`,
      `sas scene compose --description "2-bar disco beat" --scene-name "Disco" --bar-length 2 --tracks '[{"name":"Bass","role":"bass"}]'`,
    ],
  },
  description: `On core projects, successful completion includes an acknowledged save. Failed or cancelled composition retains acknowledged resources and reports IDs/stage evidence; no rollback or checkpoint is performed. Create a BRAND-NEW scene populated with AI-generated tracks in a single tool call. Orchestrates scene creation, contract generation (key/chords/BPM/genre from the description), N track creations, per-track MIDI generation (failure-isolated), and rolls back on catastrophic failure. IMPORTANT: this ALWAYS makes a new scene — it does NOT add tracks to an existing scene.

WHEN TO USE: User wants a full composition from a description. This is THE tool for "make me X" prompts where X has any specificity at all — "make me a chill lo-fi beat", "create a funky jam", "give me a 2-bar disco verse", "techhouse track" — call it with description=the user's phrase and a reasonable tracks=[{name,role,prompt},...] (default kicks/bass/keys works for most beats). The contract (genre/key/chords/BPM) is inferred from the description automatically.
WHEN NOT TO USE: For VAGUE prompts where you don't yet know enough to seed a contract — "make me something", "do whatever", "compose a song" with no genre/mood signal — call ask_user FIRST to get a one-line description, then come back here. Do NOT guess for the user when the description would be empty or a single generic word. Also do NOT use when the user means the CURRENT/ACTIVE scene (compose_scene always creates a new one); for that use add_instrument or dsl_track_create + dsl_generate_midi. For contract-only iteration (set up genre/chords before locking in instruments), use compose_contract. For single-track additions to an existing scene, use add_instrument. For editing existing tracks, use dsl_generate_midi / fx_add_plugin. For playback, use play_scene.
INPUTS:
  - description="chill lo-fi" (required — drives the LLM contract extraction: genre, key, chords, BPM)
  - sceneName="Verse" (required — display name)
  - barLength=4 (OPTIONAL — scene loop length in bars: 2, 4, 8, or 16. Defaults to 4. Override when the user specifies the SCENE length: "a 2-bar loop", "a short 2-bar disco beat", "an 8-bar verse". This is the SCENE's repeat length, distinct from the per-track \`bars\` field below which controls MIDI clip length.)
  - timeSignature="3/4" (OPTIONAL — one of ${ALLOWED_TIME_SIGNATURES.join(', ')}. When omitted the scene inherits the active scene's meter, empty project → 4/4.)
  - tracks=[{name,role,prompt,bars?,key?,mode?}] (required — per-track specs; \`bars\` here is the MIDI clip length, NOT the scene length)
OUTPUTS: success → { changes: { sceneName, sceneId, dbSceneId, barLength, timeSignature, trackNames, midiSucceeded[], midiFailed[] }, events }. Partial success (some MIDI failed) → success=true with midiFailed populated and a retry suggestion. Full failure → rolls back scene + tracks, returns success=false with a structured remediation and prerequisiteChain.`,
  inputSchema: {
    type: 'object',
    properties: {
      description: {
        type: 'string',
        description: 'Free-text description of the desired composition. Drives the LLM contract extraction (genre, key, chords, BPM).',
      },
      sceneName: {
        type: 'string',
        description: 'Display name for the new scene.',
      },
      barLength: {
        type: 'number',
        enum: [...ALLOWED_SCENE_BARS],
        description: 'Loop length of the SCENE in bars. Must be 2, 4, 8, or 16. Defaults to 4. Override when the user specifies scene length, e.g. "a 2-bar disco beat".',
      },
      timeSignature: {
        type: 'string',
        enum: [...ALLOWED_TIME_SIGNATURES],
        description:
          'Time signature ("N/D") for the new scene. When omitted the scene inherits the active scene\'s meter (empty project → "4/4").',
      },
      tracks: {
        type: 'array',
        description: 'Tracks to create and generate MIDI for.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            role: { type: 'string' },
            prompt: { type: 'string' },
            bars: { type: 'number', description: 'MIDI clip length in bars (per-track). Distinct from the scene-level barLength above.' },
            key: { type: 'string' },
            mode: { type: 'string' },
          },
          required: ['name', 'role', 'prompt'],
        },
      },
    },
    required: ['description', 'sceneName', 'tracks'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      sceneName:     { type: 'string', description: 'Display name of the new scene.' },
      sceneId:       { type: 'string', description: 'Engine scene id (pass to scene_activate, scene_add_track, dsl_track_create.sceneId).' },
      dbSceneId:     { type: 'string', description: 'DB UUID for the new scene row.' },
      barLength:     { type: 'number', description: 'Effective scene loop length in bars (2, 4, 8, or 16).' },
      timeSignature: { type: 'string', description: 'Effective time signature "N/D" — requested value, or inherited from the active scene.' },
      trackNames:    { type: 'array',  description: 'Names of every track requested (regardless of MIDI success).' },
      midiSucceeded: { type: 'array',  description: 'Tracks that received MIDI — array of { track, notesGenerated }.' },
      midiFailed:    { type: 'array',  description: 'Tracks where MIDI generation failed — array of { track, error }; success can still be true if at least one track got MIDI.' },
    },
    required: ['sceneName', 'barLength', 'trackNames', 'midiSucceeded', 'midiFailed'],
  },
  async handler(params): Promise<OperationResult> {
    const description = params.description as string;
    const sceneName = params.sceneName as string;
    const tracks = params.tracks as ComposeTrackSpec[];

    if (!Array.isArray(tracks) || tracks.length === 0) {
      const remediation = mkRemediation('validation_failed', {
        reason: 'compose_scene requires a non-empty tracks array.',
        fix: 'For a brand-new empty scene (just name + bar length, no AI tracks), call scene_create instead — that is the right tool for "create a scene called X" without an instrument list. For an AI-composed scene, pass tracks=[{name,role,prompt},...]. Example: tracks=[{"name":"Bass","role":"bass","prompt":"deep, slow"}].',
        mcp: { tool: 'scene_create', args: { name: 'Verse' } },
      });
      return {
        success: false,
        action: 'compose_scene',
        message: 'compose_scene requires a non-empty tracks array — for an empty scene use scene_create',
        error: 'tracks must be a non-empty array',
        remediation,
        suggestion: remediationToSuggestion(remediation),
        nextSteps: [
          {
            description: 'Create an empty scene with the requested name and bar length',
            cli: `sas scene create "${typeof params.sceneName === 'string' ? params.sceneName : 'Verse'}"`,
            mcp: {
              tool: 'scene_create',
              args: { name: typeof params.sceneName === 'string' ? params.sceneName : 'Verse' },
            },
            priority: 'primary',
          },
        ],
      };
    }

    // Validate the optional barLength early so the remediation envelope
    // points the agent at the supported values without burning an LLM
    // round-trip through the workflow's gates.
    let barLength: number | undefined;
    if (params.barLength !== undefined && params.barLength !== null) {
      const n = Number(params.barLength);
      if (!Number.isFinite(n) || !ALLOWED_SCENE_BARS.includes(n)) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${params.barLength}`,
          fix: `Pass barLength as 2, 4, 8, or 16 (or omit it to use the default of 4).`,
        });
        return {
          success: false,
          action: 'compose_scene',
          message: 'Invalid barLength',
          error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${params.barLength}`,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      barLength = n;
    }

    // Meter twin of the barLength block above (Migration 078).
    let timeSignature: string | undefined;
    if (params.timeSignature !== undefined && params.timeSignature !== null) {
      const ts = String(params.timeSignature);
      if (!(ALLOWED_TIME_SIGNATURES as readonly string[]).includes(ts)) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — got ${params.timeSignature}`,
          fix: `Pass timeSignature as "N/D" from the supported list (e.g. "3/4", "6/8"), or omit it to inherit the active scene's meter.`,
        });
        return {
          success: false,
          action: 'compose_scene',
          message: 'Invalid timeSignature',
          error: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — got ${params.timeSignature}`,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      timeSignature = ts;
    }

    // compose_scene takes 30-90s in apply mode (per-track LLM gen). Wrap with
    // the uniform async-job contract so the agent gets a jobId immediately
    // and knows to wait_for_job before play_scene.
    const project = projectBindingService.getCurrentProject();
    return startAsyncJob(
      {
        toolName: 'compose_scene',
        metadata: {
          projectId: project?.id,
          sceneName,
          trackCount: tracks.length,
        },
        etaSeconds: { min: 30, max: 90 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'composed scene',
      },
      async (reportProgress) => {
        reportProgress(5, 'Generating contract + tracks…');
        const result = await runComposeScene({ description, sceneName, tracks, barLength, timeSignature });
        // Surface the sync envelope as the job's result so wait_for_job
        // returns the same shape callers would see synchronously.
        return result.success
          ? { ok: true, data: result }
          : { ok: false, error: result.error ?? result.message ?? 'compose_scene failed' };
      },
    );
  },
};
