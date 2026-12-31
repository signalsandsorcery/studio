/**
 * S-573 (Steve, D-475: "EVERY UI feature should be able to be controlled via an API"): two buttons of projects made
 * with the new engine that had no tool at all: the contract prompt's submit on a scene, and a panel's "add track".
 *
 * Both are CORE-ONLY (tool-core-classification.ts `CORE_ONLY_TOOLS`): with no core project open they are hidden from
 * every listing and refused before their handler runs, so the legacy surface is unchanged (a legacy-engine project has
 * compose_contract / set_musical_context and dsl_track_create / add_instrument). On a core project the registry routes
 * them to their core handlers (core/core-ui-parity-handlers.ts); the handlers below only answer if that routing were
 * ever bypassed.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { unsupportedInCoreResult } from './lib/core-tool-result';

function onlyOnCore(action: string): OperationResult {
  return unsupportedInCoreResult(action, 'it runs on projects made with the new engine only');
}

export const scene_generate_contract: ToolDefinition = {
  name: 'scene_generate_contract',
  deferLoading: true,
  emits: ['scene:musical-context-changed'],
  cli: {
    command: 'scene generate-contract',
    examples: [
      'sas run scene_generate_contract -p prompt="funky breaks"',
      'sas run scene_generate_contract -p sceneId="Scene 2" -p prompt="a waltz in 3/4, dreamy"',
    ],
  },
  description: `Generate a scene's musical contract (key, chords, tempo, genre) from a description, exactly as typing it into the scene's Contract box does (projects made with the new engine only).

WHEN TO USE: "give this scene a funky breaks contract", "describe the verse as dreamy lo-fi". On a scene with no tracks everything is written. With tracks, only what is missing is: key, chords and genre when the scene has no chords (after a length change cleared them, say), the genre alone when it has chords but no description; its bars, meter and tempo stay. A scene with tracks, chords and a description is refused (the panel's "Contract Locked" rule).
WHEN NOT TO USE: To set the key or chords yourself, use set_musical_context. To make a NEW scene with a contract on a legacy-engine project, use compose_contract.
INPUTS: prompt (required): the description; it may name a bar count ("8 bars") or a meter ("in 3/4"), which the scene then takes. sceneId (optional): the scene (name or id); default the active scene.
OUTPUTS: success → { changes: { sceneId, key, mode, chords, bars, timeSignature, bpm, suggestedBpm, bpmLocked, genre, usedDefaults } }; chords is null and chordsKept true when the scene kept its own. The tempo follows the contract only while the project has one scene (the BPM lock); the description is stored on the scene, as the Contract box stores it; one undo step reverts the whole contract, the description included.`,
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'The description the contract is generated from.' },
      sceneId: { type: 'string', description: 'The scene (name or id); default the active scene.' },
    },
    required: ['prompt'],
  },
  async handler(): Promise<OperationResult> {
    return onlyOnCore('scene_generate_contract');
  },
};

export const panel_create_track: ToolDefinition = {
  name: 'panel_create_track',
  deferLoading: true,
  emits: ['track:created'],
  cli: {
    command: 'panel create-track',
    examples: [
      'sas run panel_create_track -p panel=synths -p name="Lead" -p loadSynth=true',
      'sas run panel_create_track -p panel=drums -p name="Kick" -p role=kicks',
    ],
  },
  description: `Make a track in a panel (drums, synths, bass, pads, ...) the way the panel's own "add track" does: the track belongs to that panel, joins its bus when it has one, and gets its instrument when loadSynth is true (projects made with the new engine only).

WHEN TO USE: "add a synth track", "make a drum track called Kick". Then put a sound on it (dsl_set_drum_kit for drums) and write notes (midi_write_notes).
INPUTS: panel (required): drums | instruments | synths | bass | pads | arps | ensemble | loops (or a generator plugin id). name, role (optional). loadSynth (optional boolean) with synthName or instrumentPluginId (default: the built-in Simulacrum). trackIndex (optional, 0-based). sceneId (optional): must be the active scene (a panel makes tracks in its active scene).
OUTPUTS: success → { changes: { trackId, name, panel, sceneId, role, instrumentPluginId, instrumentName, chain } }. A failed instrument load takes the new track out again and says why.`,
  inputSchema: {
    type: 'object',
    properties: {
      panel: { type: 'string', description: 'Which panel makes the track: drums | instruments | synths | bass | pads | arps | ensemble | loops (or a generator plugin id).' },
      name: { type: 'string', description: 'The track name (default: the panel\'s).' },
      role: { type: 'string', description: 'The track role (a plural role token, e.g. kicks, leads).' },
      loadSynth: { type: 'boolean', description: 'Load an instrument on the new track.' },
      synthName: { type: 'string', description: 'The instrument by name when loadSynth (default: the built-in Simulacrum).' },
      instrumentPluginId: { type: 'string', description: 'The instrument by scanned plugin id when loadSynth (wins over synthName).' },
      trackIndex: { type: 'number', description: 'Where in the scene (0-based); default the end.' },
      sceneId: { type: 'string', description: 'Optional: the active scene (any other is refused).' },
    },
    required: ['panel'],
  },
  async handler(): Promise<OperationResult> {
    return onlyOnCore('panel_create_track');
  },
};

/**
 * S-593 (D-499 headless parity): the arranger's "Hear without" checkbox (`arrangement:setSceneGainsBypassed`), which
 * had no tool. Core-only: its core handler is the core's `arrangement.setHearWithout` session switch
 * (core/core-transport-handlers.ts); the IPC door runs the same handler (core-arrangement-pane.ts).
 */
export const arrangement_set_hear_without: ToolDefinition = {
  name: 'arrangement_set_hear_without',
  deferLoading: true,
  emits: [],
  emitsNone: 'A playback-session switch: the document, the scene levels and every render keep the levels, so no project state changes to announce (the answer carries the switch).',
  uiReload: false,
  cli: {
    command: 'arrangement set-hear-without',
    examples: ['sas run arrangement_set_hear_without -p on=true', 'sas run arrangement_set_hear_without -p on=false'],
  },
  description: `Play the arrangement without its scene levels (on=true) or with them again (on=false), exactly as the "Hear without" box in the arranger's Match scene levels panel does (projects made with the new engine only).

WHEN TO USE: "let me hear it without the scene levels", "A/B the scene levels", "turn Hear without off".
WHEN NOT TO USE: To change a scene's level, use arrangement_set_scene_gain or scene_set_level. To even out the levels, use arrangement_normalize_kick_levels.
INPUTS: on (required boolean): true = play without the scene levels, false = with them.
OUTPUTS: success → { changes: { hearWithout } }. Playback only: the project, the scene levels and exports keep the levels; the switch is not saved and is not an undo step. A playing arrangement keeps its place.`,
  inputSchema: {
    type: 'object',
    properties: {
      on: { type: 'boolean', description: 'true = play without the scene levels; false = with them.' },
    },
    required: ['on'],
  },
  async handler(): Promise<OperationResult> {
    return onlyOnCore('arrangement_set_hear_without');
  },
};

export const coreUiParityTools: ToolDefinition[] = [scene_generate_contract, panel_create_track, arrangement_set_hear_without];
