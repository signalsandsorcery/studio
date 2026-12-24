/**
 * add_instrument tool — registry-facing wrapper for the add-instrument workflow.
 *
 * One-call "add a bass", "drop in an arp", "give me a pad" primitive.
 * Rolls back the track if MIDI generation fails (no orphaned empty tracks).
 */

import type { ToolDefinition, OperationResult } from '../../shared/types/tool-registry.types';
import { runAddInstrument, type AddInstrumentInput } from './add-instrument';
import { startAsyncJob } from '../services/async-job-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';

export const addInstrumentTool: ToolDefinition = {
  name: 'add_instrument',
  cli: {
    command: 'instrument add',
    examples: [
      'sas instrument add --name Bass --role bass --prompt "walking bass"',
      'sas run add_instrument -p name=Bass -p role=bass -p prompt="walking bass"',
    ],
  },
  description: `Add a single AI-composed track to the active scene: creates the track, generates MIDI, rolls back on failure. One round-trip for the common "add a bass" / "drop in an arp" request.

WHEN TO USE: User wants one new instrument added to the current scene ("add a bass", "give me a pad", "drop in an arp", "one more track of deep sub"). Preferred over dsl_track_create + dsl_generate_midi when the agent wants a single atomic operation.
WHEN NOT TO USE: For building a whole scene from scratch, use compose_scene (it handles multiple tracks with partial-success). For regenerating MIDI on an existing track, use dsl_generate_midi directly.
INPUTS: name="Sub Bass" (required), role="bass"|"keys"|"lead"|"pads"|"strings"|"brass"|"winds"|"bells"|"plucked"|"kicks"|"snares"|"hats"|"808s"|"perc"|"atmospheres"|"fx"|"vocals" (required — must be a Surge XT-backed InstrumentType; do NOT pass "drums", "melody", "chords", "arp", "pad" — those are legacy aliases), prompt="deep, slow lo-fi" (required), bars=4 (optional), key="A" (optional), mode="minor" (optional).
OUTPUTS: success → { changes: { trackName, role, trackId, notesGenerated }, events: [track:created, ...] }. Failure → { suggestion } pointing at the fix (no-project, no-scene, retry with simpler prompt, etc.). On MIDI-failure, the track is DELETED (rolled back) so the scene stays clean.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Display name for the new track.' },
      role: {
        type: 'string',
        canonical: 'instrument_type',
        description:
          'Track role — drives preset category and generation prompting. Must be a Surge XT-backed InstrumentType: bass, keys, lead, pads, strings, brass, winds, bells, plucked, kicks, snares, hats, 808s, perc, atmospheres, fx, vocals.',
      },
      prompt: {
        type: 'string',
        description: 'Natural-language description of what to generate.',
      },
      bars: { type: 'number', description: 'Length in bars (1-32). Optional.' },
      key: { type: 'string', description: 'Musical key (e.g. "A"). Optional — defaults to scene context.' },
      mode: { type: 'string', description: 'Mode (e.g. "minor", "major"). Optional.' },
    },
    required: ['name', 'role', 'prompt'],
  },
  async handler(params): Promise<OperationResult> {
    const input: AddInstrumentInput = {
      name: params.name as string,
      role: params.role as string,
      prompt: params.prompt as string,
      bars: params.bars as number | undefined,
      key: params.key as string | undefined,
      mode: params.mode as string | undefined,
    };

    if (!input.name || !input.role || !input.prompt) {
      return {
        success: false,
        action: 'add_instrument',
        message: 'add_instrument requires name, role, and prompt',
        error: 'missing required fields',
        suggestion:
          'Pass all three: name="Bass", role="bass", prompt="deep, slow lo-fi bass".',
      };
    }

    // add_instrument takes 15-30s (single-track LLM MIDI gen + preset).
    // Wrap with the uniform async-job contract.
    const project = projectBindingService.getCurrentProject();
    return startAsyncJob(
      {
        toolName: 'add_instrument',
        metadata: {
          projectId: project?.id,
          trackName: input.name,
          role: input.role,
        },
        etaSeconds: { min: 15, max: 30 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'instrument (track + MIDI)',
      },
      async (reportProgress) => {
        reportProgress(10, 'Creating track + generating MIDI…');
        const result = await runAddInstrument(input);
        return result.success
          ? { ok: true, data: result }
          : { ok: false, error: result.error ?? result.message ?? 'add_instrument failed' };
      },
    );
  },
};
