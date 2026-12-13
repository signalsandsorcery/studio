/**
 * generate_track tool — first-turn primitive for "generate a bassline".
 *
 * Atomic chain: ensure-project (returns prereq chain if missing) →
 * ensure-scene (auto-create if needed) → create-track → optional
 * set-musical-context → dsl_generate_midi → rollback on failure.
 *
 * Distinguished from `add_instrument` (which requires an active scene
 * already exists) and from `compose_scene` (which builds N tracks at once):
 *
 *   - `generate_track` bundles the full chain so a first-turn agent can
 *     respond to "generate a bassline" with one tool call.
 *   - On failure, every artifact created during this run is rolled back —
 *     no orphan tracks, no orphan scenes.
 *   - When the project is unbound, the response carries the same
 *     `prerequisiteChain` the granular tool would return, for UX
 *     consistency.
 */

import type { ToolDefinition, OperationResult } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import {
  createSceneWithEngine,
  deleteSceneWithEngine,
} from '../services/scene-service';
import { createTrackWithEngine } from '../services/track-service';
import { generateMidi } from '../tools/generation-midi-tools';
import { requireProjectAsync } from '../tools/lib/prerequisites';

export interface GenerateTrackInput {
  role: string;
  prompt: string;
  name?: string;
  sceneName?: string;
  bpm?: number;
  key?: string;
  mode?: string;
  bars?: number;
}

function defaultTrackName(role: string): string {
  if (!role) return 'Track';
  return role.charAt(0).toUpperCase() + role.slice(1);
}

async function setSceneContextIfRequested(
  sceneId: string,
  bpm?: number,
  key?: string,
  mode?: string
): Promise<void> {
  if (bpm === undefined && !key && !mode) return;
  const engine = await getSharedEngine();
  if (bpm !== undefined) {
    try {
      await engine.transportSetBPM(bpm);
    } catch {
      // best effort — engine BPM is global, scene-context tooling handles
      // per-scene key/mode below
    }
  }
  // Per-scene musical context lives in the DB; rather than re-implement
  // it here, defer to the existing musical-context tool by direct import.
  // We avoid a tool-registry round-trip so the workflow stays linear.
  if (key || mode) {
    try {
      const { set_musical_context } = await import('../tools/musical-context-tools');
      // set_musical_context is a tool definition; call the handler directly
      // so we don't take a tool-registry round-trip from inside this workflow.
      await set_musical_context.handler({ sceneId, key, mode });
    } catch {
      // Non-fatal — generation still proceeds with whatever context exists.
    }
  }
}

export async function runGenerateTrack(
  input: GenerateTrackInput
): Promise<OperationResult> {
  const action = 'generate_track';

  // 1. ensure project (returns chain on failure)
  const projectCheck = await requireProjectAsync(action);
  if (!projectCheck.ok) return projectCheck.errorResult;
  const project = projectCheck.project;

  // Rollback ledger — LIFO compensation on failure.
  const rollback: Array<() => Promise<void>> = [];

  let createdSceneId: string | null = null;
  try {
    // 2. ensure scene
    let sceneId = project.activeSceneId;
    if (!sceneId) {
      const sceneName = input.sceneName ?? 'Scene 1';
      const created = await createSceneWithEngine(sceneName);
      sceneId = created.engineSceneId;
      createdSceneId = sceneId;
      rollback.push(async () => {
        try {
          await deleteSceneWithEngine(createdSceneId!);
          const engine = await getSharedEngine();
          if (typeof (engine as { deleteScene?: unknown }).deleteScene === 'function') {
            await (engine as { deleteScene: (id: string) => Promise<unknown> }).deleteScene(
              createdSceneId!
            );
          }
        } catch {
          // best effort
        }
      });
    }

    // 3. create track
    const trackName = input.name ?? defaultTrackName(input.role);
    const trackResult = await createTrackWithEngine({
      name: trackName,
      role: input.role,
      engineSceneId: sceneId,
      prompt: input.prompt,
    });
    const trackId = trackResult.engineTrackId;
    rollback.push(async () => {
      try {
        const engine = await getSharedEngine();
        await engine.deleteTrack(trackId);
      } catch {
        // best effort
      }
    });

    // 4. optional musical context
    await setSceneContextIfRequested(sceneId, input.bpm, input.key, input.mode);

    // 5. MIDI generation
    const midi = await generateMidi({
      track: trackName,
      trackGuid: trackId,
      role: input.role,
      description: input.prompt,
      style: input.prompt,
      bars: input.bars,
      key: input.key,
      mode: input.mode,
    });
    if (!midi.success) {
      throw new Error(midi.error ?? midi.message ?? 'MIDI generation failed');
    }

    // Phase 5 envelope: render an audio preview so the agent can
    // describe / verify the result without a follow-up call. Best-effort —
    // a render failure here does NOT fail the whole workflow.
    let audioEnvelope: unknown = undefined;
    try {
      const { getOrRender } = await import('../services/audio-preview-service');
      const previewResult = await getOrRender({ sceneId });
      if (previewResult.ok) {
        audioEnvelope = previewResult.preview;
      }
    } catch {
      // Best-effort; the track + MIDI are already committed.
    }

    const midiChanges = midi.changes as {
      notes_generated?: number;
      quality?: unknown;
    } | undefined;

    return {
      success: true,
      action,
      message: `Generated ${input.role} track '${trackName}' with MIDI`,
      changes: {
        sceneId,
        sceneCreated: createdSceneId !== null,
        trackId,
        trackName,
        role: input.role,
        notesGenerated: midiChanges?.notes_generated ?? null,
        ...(midiChanges?.quality ? { quality: midiChanges.quality } : {}),
        ...(audioEnvelope ? { audio: audioEnvelope } : {}),
      },
      events: [
        makeDomainEvent('track:created', {
          sceneId,
          trackId,
          engineTrackId: trackId,
          role: input.role,
          displayName: trackName,
          kind: 'synth',
        }),
        makeDomainEvent('workflow:completed', {
          workflow: action,
          success: true,
          childEventCount: 1,
          summary: `Generated ${input.role} track '${trackName}'`,
        }),
      ],
    };
  } catch (err) {
    // LIFO rollback
    for (let i = rollback.length - 1; i >= 0; i--) {
      try {
        await rollback[i]();
      } catch {
        // continue rolling back even if a step fails
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      action,
      message: `generate_track failed`,
      error: message,
      suggestion:
        'Try again with a simpler prompt, or use dsl_track_create + dsl_generate_midi separately to iterate.',
      events: [
        makeDomainEvent('workflow:completed', {
          workflow: action,
          success: false,
          childEventCount: 0,
          summary: message,
        }),
      ],
    };
  }
}

export const generateTrackTool: ToolDefinition = {
  name: 'generate_track',
  cli: {
    command: 'generate track',
    examples: [
      'sas generate track --role bass --prompt "walking bass in Am"',
      'sas run generate_track -p role=keys -p prompt="warm pad chords"',
      `sas run generate_track --json '{"role":"drums","prompt":"boom bap","sceneName":"Verse","bpm":90}'`,
    ],
  },
  description: `One-call generation primitive for "generate a bassline" / "give me drums" / "make me a melody". Bundles project check, scene auto-creation, track creation, optional musical-context setup, and MIDI generation into a single workflow.

WHEN TO USE: First-turn agent request like "generate a bassline" — produces a playable track from one call. Auto-creates a scene if there isn't an active one. On legacy-engine projects, failures roll back the created track and scene. On core projects, failures may retain created resources; partial-failure replies report known IDs and uncertain outcomes so another edit is never deleted.
WHEN NOT TO USE: For multi-track outcomes ("compose a full beat") use compose_scene. To regenerate MIDI on an existing track use dsl_generate_midi. To add an instrument to a known scene use add_instrument.
INPUTS: role="bass" (required), prompt="walking bass in Am" (required), name="Sub Bass" (optional, defaults to capitalized role), sceneName="Verse" (optional, used only when no scene is active), bpm=90 (optional), key="A" (optional), mode="minor" (optional), bars=4 (optional).
OUTPUTS: success → { changes: { sceneId, sceneCreated, trackId, trackName, role, notesGenerated }, events: [track:created, workflow:completed] }. Failure with no project → returns the prerequisite chain in remediation. Core success may include contextChanges, contextRefusals, uncertainOutcomes and warnings when optional context was not fully confirmed. Other failures → legacy-engine projects roll back created resources; core reports retained resource IDs and any uncertain outcomes.`,
  inputSchema: {
    type: 'object',
    properties: {
      role: { type: 'string', canonical: 'instrument_type', description: 'Track role (bass, drums, keys, lead, pads, etc.).' },
      prompt: { type: 'string', description: 'Natural-language description of what to generate.' },
      name: { type: 'string', description: 'Optional display name. Defaults to capitalized role.' },
      sceneName: {
        type: 'string',
        description: 'Optional name for the scene to create when none is active.',
      },
      bpm: { type: 'number', description: 'Optional tempo (BPM) to apply to the project.' },
      key: { type: 'string', description: 'Optional musical key (e.g. "A").' },
      mode: { type: 'string', description: 'Optional mode ("minor", "major", etc.).' },
      bars: { type: 'number', description: 'Length in bars (1-32). Optional.' },
    },
    required: ['role', 'prompt'],
  },
  async handler(params): Promise<OperationResult> {
    const role = params.role as string;
    const prompt = params.prompt as string;
    if (!role || !prompt) {
      return {
        success: false,
        action: 'generate_track',
        message: 'generate_track requires role and prompt',
        error: 'missing required fields',
        suggestion:
          'Pass at least role="bass" and prompt="walking bass in Am". Example: sas generate track --role bass --prompt "walking bass in Am"',
      };
    }
    // Project gate runs in the handler body so the AST walker detects the
    // prereq helper directly. The deeper orchestration lives in
    // runGenerateTrack which also re-checks (defense in depth).
    const projectCheck = await requireProjectAsync('generate_track');
    if (!projectCheck.ok) return projectCheck.errorResult;
    return runGenerateTrack({
      role,
      prompt,
      name: params.name as string | undefined,
      sceneName: params.sceneName as string | undefined,
      bpm: params.bpm as number | undefined,
      key: params.key as string | undefined,
      mode: params.mode as string | undefined,
      bars: params.bars as number | undefined,
    });
  },
};
