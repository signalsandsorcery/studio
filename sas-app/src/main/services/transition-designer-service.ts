/**
 * What is left of the first Transition Designer: the notes that join two scenes, asked from the model and brought into
 * shape. Making, placing and removing the layers is core-transitions.ts.
 */

import type DatabaseType from 'better-sqlite3';
import type { PluginMidiNote } from '../../shared/types/plugin-sdk.types';
import { LLM_PROMPT_ROLES } from '../../music-engine/constants/instrument-classification';
import { MidiProcessor } from '../../services/midi/post-processing/midi-processor';
import type { ProcessingOptions } from '../../services/midi/post-processing/midi-processor';
import type { ClipSpec as ServicesClipSpec, Note } from '../../services/midi/schemas/clip-spec.schema';
import { getLLMService } from './llm-service';
import { buildCrossfadeInpaintPrompt } from '../../shared/transition/crossfade-inpaint';

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------

/** The four Transition Designer panel families. */
export type TransitionFamily = 'synth' | 'drum' | 'instrument' | 'loops';

/** Owning panel plugin id per family — the plugin_id metas are written under. */
export const FAMILY_PLUGIN_IDS: Record<TransitionFamily, string> = {
  synth: '@signalsandsorcery/synth-generator',
  drum: '@signalsandsorcery/drum-generator',
  instrument: '@signalsandsorcery/instrument-generator',
  loops: '@signalsandsorcery/loops',
};

/** Per-panel track ceiling (mirrors the panels' MAX_TRACKS). */
export const MAX_TRACKS_PER_FAMILY = 16;

type Db = DatabaseType.Database;

// ---------------------------------------------------------------------------
// Transition scene context
// ---------------------------------------------------------------------------

export interface TransitionSceneRow {
  dbSceneId: string;
  /** User-facing label (display_name, falling back to the internal name). */
  name: string;
  sceneType: 'scene' | 'transition';
  fromSceneId: string | null;
  toSceneId: string | null;
  bars: number;
  /** Migration 078: the scene's "N/D" meter ('4/4' fallback). */
  timeSignature: string;
}

/** Read one scene row, project-scoped. Null when it doesn't exist in the project. */
export function readSceneRow(db: Db, projectId: string, dbSceneId: string): TransitionSceneRow | null {
  const row = db
    .prepare(
      `SELECT id, name, display_name, scene_type, transition_from_scene_id, transition_to_scene_id, length_bars, time_signature
         FROM loop_sections WHERE id = ? AND project_id = ?`,
    )
    .get(dbSceneId, projectId) as
    | {
        id: string;
        name: string;
        display_name: string | null;
        scene_type: string | null;
        transition_from_scene_id: string | null;
        transition_to_scene_id: string | null;
        length_bars: number | null;
        time_signature: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    dbSceneId: row.id,
    name: row.display_name ?? row.name,
    sceneType: row.scene_type === 'transition' ? 'transition' : 'scene',
    fromSceneId: row.transition_from_scene_id,
    toSceneId: row.transition_to_scene_id,
    bars: typeof row.length_bars === 'number' && row.length_bars > 0 ? row.length_bars : 4,
    timeSignature: row.time_signature ?? '4/4',
  };
}

// ---------------------------------------------------------------------------
// Bridge MIDI generation
// ---------------------------------------------------------------------------

/**
 * JSON note-schema system prompt — mirrors the panels' `buildMidiSystemPrompt`
 * (the output schema is shared across all three MIDI panels; the drum panel's
 * flatten step happens AFTER parsing, so one system prompt serves all).
 */
export function buildBridgeSystemPrompt(validRoles: readonly string[] = LLM_PROMPT_ROLES): string {
  return `You are a MIDI composition AI. Given a musical context and text description, generate MIDI notes.

Respond with ONLY a JSON object in this format:
{
  "notes": [
    { "pitch": 60, "startBeat": 0, "durationBeats": 1, "velocity": 100 }
  ],
  "role": "bass"
}

Rules:
- pitch: MIDI note number 0-127
- startBeat: position in quarter-note beats from start of clip (0-based)
- durationBeats: duration in quarter-note beats
- velocity: 1-127
- Keep notes within the key and scale provided
- Match the style described in the prompt
- role: instrument role — MUST be one of: ${validRoles.join(', ')}`;
}

/** Parse the LLM JSON response and extract valid MIDI notes (panel-identical validation). */
export function parseBridgeNoteResponse(content: string): PluginMidiNote[] | null {
  try {
    let jsonStr = content.trim();
    const fenceMatch = jsonStr.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
    if (fenceMatch) {
      jsonStr = fenceMatch[1].trim();
    }
    const parsed: unknown = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null || !('notes' in parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.notes)) return null;

    const validNotes: PluginMidiNote[] = [];
    for (const raw of obj.notes) {
      if (typeof raw !== 'object' || raw === null) continue;
      const note = raw as Record<string, unknown>;
      const pitch = typeof note.pitch === 'number' ? note.pitch : NaN;
      const startBeat = typeof note.startBeat === 'number' ? note.startBeat : NaN;
      const durationBeats = typeof note.durationBeats === 'number' ? note.durationBeats : NaN;
      const velocity = typeof note.velocity === 'number' ? note.velocity : NaN;
      if (
        !isNaN(pitch) && pitch >= 0 && pitch <= 127 &&
        !isNaN(startBeat) && startBeat >= 0 &&
        !isNaN(durationBeats) && durationBeats > 0 &&
        !isNaN(velocity) && velocity >= 1 && velocity <= 127
      ) {
        validNotes.push({
          pitch: Math.round(pitch),
          startBeat,
          durationBeats,
          velocity: Math.round(velocity),
          channel: 0,
        });
      }
    }
    return validNotes;
  } catch {
    return null;
  }
}

/**
 * Family-faithful post-processing — replicates the PluginHost `postProcessMidi`
 * mapping onto `MidiProcessor.processClipSpec` (no host instance in main tools):
 *   - synth      → quantize + removeOverlaps (SynthGeneratorPanel semantics)
 *   - drum       → flatten pitch→60 FIRST (caller), then removeOverlaps only,
 *                  never quantize (DrumGeneratorPanel semantics)
 *   - instrument → neither (polyphonic; InstrumentGeneratorPanel semantics)
 */
export function postProcessBridgeNotes(notes: PluginMidiNote[], family: TransitionFamily): PluginMidiNote[] {
  if (family === 'loops') return notes;
  const options: ProcessingOptions = {
    quantize: family === 'synth',
    removeOverlaps: family !== 'instrument',
  };
  const internalNotes: Note[] = notes.map((n): Note => ({
    start_qn: n.startBeat,
    dur_qn: n.durationBeats,
    pitch: n.pitch,
    vel: n.velocity,
    chan: n.channel ?? 0,
  }));
  const spec: ServicesClipSpec = {
    meta: {
      role: 'lead' as const,
      key: 'C' as const,
      mode: 'major' as const,
      bars: 4,
      time_signature: 'from_project' as const,
      swing: 0,
    },
    constraints: {
      density: 3,
      allow_nondiatonic: false,
      quantize_grid: '1/16' as const,
      humanize: 10,
    },
    notes: internalNotes,
  };
  const processed = MidiProcessor.processClipSpec(spec, options);
  return processed.notes.map((n: Note): PluginMidiNote => ({
    pitch: n.pitch,
    startBeat: n.start_qn,
    durationBeats: n.dur_qn,
    velocity: n.vel,
    channel: n.chan ?? 0,
  }));
}

export interface BridgeMidiInput {
  family: Exclude<TransitionFamily, 'loops'>;
  role: string;
  bars: number;
  contextBlock: string;
  originName: string;
  targetName: string;
  originKey: string | null;
  targetKey: string | null;
  originNotes: PluginMidiNote[];
  targetNotes: PluginMidiNote[];
}

/**
 * Generate the bridge clip via MIDI INPAINTING — same prompt builder + output
 * schema + per-family post-processing as the panels. Throws on LLM
 * unavailability or an unusable response.
 */
export async function generateBridgeMidi(input: BridgeMidiInput): Promise<PluginMidiNote[]> {
  const llm = getLLMService();
  if (!llm.isAvailable()) {
    throw new Error('LLM service is not available — bridge generation requires login.');
  }
  const userPrompt =
    input.contextBlock +
    buildCrossfadeInpaintPrompt({
      role: input.role,
      bars: input.bars,
      originName: input.originName,
      targetName: input.targetName,
      originKey: input.originKey,
      targetKey: input.targetKey,
      originNotes: input.originNotes,
      targetNotes: input.targetNotes,
      percussive: input.family === 'drum',
    });
  const content = await llm.generate({ system: buildBridgeSystemPrompt(), user: userPrompt });
  const parsed = parseBridgeNoteResponse(content);
  if (!parsed || parsed.length === 0) {
    throw new Error('The bridge generator returned no notes.');
  }
  // Drum sampler is one-sample-per-track keyed at 60 — flatten so the sample
  // plays at native pitch (mirrors the drum panel), then family post-process.
  const flattened = input.family === 'drum' ? parsed.map((n) => ({ ...n, pitch: 60 })) : parsed;
  return postProcessBridgeNotes(flattened, input.family);
}
