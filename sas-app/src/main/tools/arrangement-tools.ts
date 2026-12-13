/**
 * Local arrangement tools (S-060, G1): seed an arrangement of the bound
 * project, play / stop it in the engine's Arrangement Edit, and report its
 * state. The LOCAL arranger (docs/local-arranger-plan.md) — not the cloud
 * arranger_* tools, which push stems to the gateway.
 *
 * D-039: the composition and the arrangement never play together. Starting
 * the arrangement stops the decks; playing it hands the one output over
 * (the engine stops the composition); arrangement_stop with
 * leaveArrangeMode:true hands it back.
 *
 * The arrangement editor in the renderer calls these same tools over
 * `tools:execute` — one surface for the UI, agents, HTTP and MCP.
 *
 * S-591C: every tool here is core-routed (its core handler is core/core-transport-handlers.ts). The legacy bodies
 * below answer the refusal their requireProject gate already gave: the legacy arrangement runtime they drove is gone.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync } from './lib/prerequisites';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';

export const arrangement_start: ToolDefinition = {
  name: 'arrangement_start',
  // S-591C: its job starts in the core handler (or, before, in the removed legacy body): declared, not walker-derived.
  asyncJob: true,
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:transport'],
  cli: {
    command: 'arrangement start',
    examples: ['sas run arrangement_start'],
  },
  description: `Enter arrange mode for the bound project's LOCAL arrangement (the song timeline built from its scenes — ONE per project) and build it in the audio engine, ready for arrangement_play. With no arrangement yet, SEEDS it: every scene once, in scene order, all layers on.

On a project made with the new engine (the Rust core) it makes the arrangement when there is none, then renders and registers the layer stems that are missing or out of date into the project; the core builds the arrangement for playback itself.

Renders every stale layer stem first (per-layer audio of each scene; only layers changed since their last render) — the first start of a project renders EVERY layer and can take minutes of engine load. Starting stops the composition decks (D-039: the composition and the arrangement never play together).

WHEN TO USE: "arrange my song", "lay the scenes out as a song", "play the arrangement" when arrangement_status reports no arrangement built.
INPUTS: none (dependsOn: job ids to wait for).
OUTPUTS: async job → { changes: { arrangementId, name, created, instanceCount, planId, lengthSeconds, stems: { total, fresh, stale, rendering, edgesPending, treatmentsPending, upToDate }, warnings } }. Then call arrangement_play.`,
  inputSchema: {
    type: 'object',
    properties: {
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Job ids to wait for' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      arrangementId: { type: 'string' },
      name: { type: 'string' },
      created: { type: 'boolean' },
      instanceCount: { type: 'number' },
      planId: { type: 'string' },
      lengthSeconds: { type: 'number' },
      stems: { type: 'object' },
      warnings: { type: 'array' },
    },
    required: ['arrangementId', 'created', 'stems'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_start';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_play: ToolDefinition = {
  name: 'arrangement_play',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:transport'],
  cli: {
    command: 'arrangement play',
    examples: ['sas run arrangement_play', 'sas run arrangement_play -p fromSeconds=30'],
  },
  description: `Play the bound project's built LOCAL arrangement from the playhead (or fromSeconds). The engine hands the one output to the arrangement and stops the composition decks (D-039). Layers never rendered render first; a layer changed since its last render plays that previous render until it is refreshed (automatically, once playback stops); a pending rebuild lands first.

WHEN TO USE: after arrangement_start — "play the arrangement", "play the song from 0:30".
INPUTS: fromSeconds (optional number ≥ 0).
OUTPUTS: { changes: { playing, pending, alreadyPlaying, arrangementId, planId } }. pending:true (playing:false) = queued behind the arrangement's own audio prep: it starts by itself when the prep finishes (arrangement_status → playPending; arrangement_stop cancels) — do not call arrangement_play again.
Refusals carry plain words in message (what's happening, what to do): ARRANGEMENT_EMPTY (run arrangement_start); RENDER_IN_PROGRESS / ARRANGEMENT_RENDER_LOCKED / TRANSITION_RENDER_IN_PROGRESS (a freeze or export the user started — retry when it finishes); ARRANGEMENT_AT_END (move the playhead back, or turn the loop on); ARRANGEMENT_BUILDING (retry in a moment).`,
  inputSchema: {
    type: 'object',
    properties: {
      fromSeconds: { type: 'number', description: 'Start position in seconds (default: the playhead)' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      playing: { type: 'boolean' },
      pending: { type: 'boolean' },
      alreadyPlaying: { type: 'boolean' },
      arrangementId: { type: 'string' },
      planId: { type: 'string' },
    },
    required: ['playing'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_play';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_stop: ToolDefinition = {
  name: 'arrangement_stop',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:transport'],
  cli: {
    command: 'arrangement stop',
    examples: ['sas run arrangement_stop', 'sas run arrangement_stop -p leaveArrangeMode=true'],
  },
  description: `Stop the LOCAL arrangement (reverb/delay tails ring out; the playhead stays unless returnToStart). Stops ONLY the arrangement — the composition's decks have their own stops (dsl_stop, deck_stop, deck_stop_all), and those never stop the arrangement. leaveArrangeMode:true also leaves arrange mode — the composition decks may play again and the composition watcher stops; the arrangement stays built for the next arrangement_play.

WHEN TO USE: "stop the arrangement", "back to composing" (leaveArrangeMode:true).
INPUTS: returnToStart (optional boolean), leaveArrangeMode (optional boolean).
OUTPUTS: { changes: { playing: false, leftArrangeMode } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      returnToStart: { type: 'boolean', description: 'Move the playhead back to 0' },
      leaveArrangeMode: { type: 'boolean', description: 'Also leave arrange mode (hand playback back to the composition)' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: { playing: { type: 'boolean' }, leftArrangeMode: { type: 'boolean' } },
    required: ['playing'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_stop';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_status: ToolDefinition = {
  name: 'arrangement_status',
  scope: 'project',
  deferLoading: true,
  // A poll (the preview control reads it every second): it must not trigger
  // the mutations:tool-executed reload cascade.
  readOnly: true,
  cli: {
    command: 'arrangement status',
    examples: ['sas run arrangement_status'],
  },
  description: `Report the bound project's LOCAL arrangement: whether arrange mode is on, the project's arrangement (ONE per project) and whether it is built, layer-stem freshness, who owns the output (arrangement / composition / none), and the playhead (seconds, bar, beat, the scene instance under it; bar is the song bar — 1 = the first section's downbeat, 0, −1 … inside the pickup bars).

WHEN TO USE: before arrangement_play ("is it built? are stems fresh?"), while playing ("where are we?").
INPUTS: none.
OUTPUTS: { changes: { arrangeMode, arrangement: { arrangementId, name, instanceCount, planId } | null, stems: { total, fresh, stale, rendering, edgesPending, treatmentsPending, upToDate }, owner, playing, playPending (a Play queued behind the audio prep — it starts by itself), position: { seconds, lengthSeconds, bar, beat, instanceId, instanceLabel } | null, pendingRebuild[], newLayers[], warnings[] } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: {
    type: 'object',
    properties: {
      arrangeMode: { type: 'boolean' },
      arrangement: { type: 'object' },
      stems: { type: 'object' },
      owner: { type: 'string' },
      playing: { type: 'boolean' },
      playPending: { type: 'boolean' },
      position: { type: 'object' },
    },
    required: ['arrangeMode', 'stems', 'owner', 'playing'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_status';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_seek: ToolDefinition = {
  name: 'arrangement_seek',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:transport'],
  cli: { command: 'arrangement seek', examples: ['sas run arrangement_seek -p seconds=42'] },
  description: `Move the LOCAL arrangement's playhead (playing or stopped; while playing it is a seamless jump). Clamped to the arrangement's length.
INPUTS: seconds (number ≥ 0).
OUTPUTS: { changes: { positionSeconds } }.`,
  inputSchema: { type: 'object', properties: { seconds: { type: 'number', description: 'Target position in seconds' } }, required: ['seconds'] },
  outputSchema: { type: 'object', properties: { positionSeconds: { type: 'number' } }, required: ['positionSeconds'] },
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_seek';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const seconds = params.seconds;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      const remediation = mkRemediation('unsupported_value', { reason: 'seconds must be a number ≥ 0.' });
      return { success: false, action, message: remediation.reason, error: 'invalid_seconds', remediation };
    }
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_loop_instance: ToolDefinition = {
  name: 'arrangement_loop_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:transport'],
  cli: {
    command: 'arrangement loop',
    examples: ['sas run arrangement_loop_instance -p index=2', 'sas run arrangement_loop_instance -p clear=true'],
  },
  description: `Loop one instance of the built LOCAL arrangement (audition a section: playback repeats that instance's span), or clear:true to play through again. The loop survives rebuilds (re-applied at the instance's new span); it clears only if the instance is deleted.
INPUTS: instanceId, index (0-based timeline position, as in arrangement_get) or instance (a label like "Chorus (2)", a scene like "the verse", or "the second chorus"), or clear:true.
OUTPUTS: { changes: { looping, instanceId } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      instanceId: { type: 'string', description: 'The instance to loop' },
      index: { type: 'number', description: 'Or its 0-based timeline position' },
      instance: { type: 'string', description: 'Or by name: a label ("Chorus (2)"), a scene ("the verse") or "the second chorus"' },
      clear: { type: 'boolean', description: 'Stop looping' },
    },
    required: [],
  },
  outputSchema: { type: 'object', properties: { looping: { type: 'boolean' }, instanceId: { type: 'string' } }, required: ['looping'] },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_loop_instance';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};


// ---------------------------------------------------------------------------
// S-178 (D-074): the ruler loop — looping by default (the whole arrangement)
// ---------------------------------------------------------------------------

export const arrangement_get_loop: ToolDefinition = {
  name: 'arrangement_get_loop',
  scope: 'project',
  deferLoading: true,
  readOnly: true, // S-192: a read, like arrangement_get / arrangement_status
  cli: { command: 'arrangement loop-get', examples: ['sas run arrangement_get_loop'] },
  description: `Read the LOCAL arrangement's ruler loop (the loop markers): the range in beats (quarter notes from the start), whether looping is on, and whether it covers the whole arrangement. By default the whole arrangement loops.
OUTPUTS: { changes: { loop: { startBeat, endBeat, enabled } | null, looping, wholeArrangement, totalBeats } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: { type: 'object', properties: { loop: { type: 'object' }, looping: { type: 'boolean' } }, required: ['looping'] },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_get_loop';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_set_loop: ToolDefinition = {
  name: 'arrangement_set_loop',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:transport'],
  cli: {
    command: 'arrangement loop-set',
    examples: [
      'sas run arrangement_set_loop -p whole=true',
      'sas run arrangement_set_loop -p instance="the chorus"',
      'sas run arrangement_set_loop -p startBeat=16 -p endBeat=32',
      'sas run arrangement_set_loop -p enabled=false',
    ],
  },
  description: `Set the LOCAL arrangement's ruler loop (the loop markers), live: playback repeats the range. Pick the range by startBeat / endBeat (quarter notes from the start), by a section (instance: a label like "Chorus (2)", a scene, or "the second chorus"; or index / instanceId), or whole=true (the whole arrangement — it follows the length). enabled=false turns looping off and keeps the markers; enabled=true alone turns it back on. Saved with the arrangement on this machine.
INPUTS: startBeat + endBeat, or instance / index / instanceId, or whole=true; enabled (optional, default true).
OUTPUTS: { changes: { loop: { startBeat, endBeat, enabled }, looping, wholeArrangement, totalBeats } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      startBeat: { type: 'number', description: 'Loop start, quarter notes from the start' },
      endBeat: { type: 'number', description: 'Loop end, quarter notes from the start' },
      instance: { type: 'string', description: 'Or a section by name: "Chorus (2)", "the verse", "the second chorus"' },
      index: { type: 'number', description: 'Or a section by 0-based timeline position' },
      instanceId: { type: 'string', description: 'Or a section by id' },
      whole: { type: 'boolean', description: 'Loop the whole arrangement (it follows the length)' },
      enabled: { type: 'boolean', description: 'Looping on (default) or off (the markers stay)' },
    },
    required: [],
  },
  outputSchema: { type: 'object', properties: { loop: { type: 'object' }, looping: { type: 'boolean' } }, required: ['looping'] },
  async handler(): Promise<OperationResult> {
    const action = 'arrangement_set_loop';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangementTools: ToolDefinition[] = [
  arrangement_start,
  arrangement_play,
  arrangement_stop,
  arrangement_status,
  arrangement_seek,
  arrangement_loop_instance,
  arrangement_get_loop,
  arrangement_set_loop,
];
