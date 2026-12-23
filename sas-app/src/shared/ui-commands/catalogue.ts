/**
 * The visible command layer's catalogue (chat-to-DAW M0, S-390; design C).
 *
 * A `ui.*` command is a named user-facing action the renderer performs with the component's OWN handler, either
 * `instant` or `narrated` (pointer glide + highlight). This file is the DATA half every surface shares:
 *  - the renderer's `CommandDefinition` = a descriptor from here + `target()` / `perform()` (renderer/commands/);
 *  - main's `CommandGateway` registers one registry tool per agent-facing descriptor (`ui.scene.select` →
 *    `ui_scene_select`, CLI `sas ui scene select`), so `/execute`, the CLI and the chat plugin reach it;
 *  - the effect-contract guard checks every `effect` / `undo` names a registered tool and its declared emits.
 *
 * Commands whose `effect` is null change no project document state through a registry tool (view-only, or
 * panel-internal like typing a prompt); when an agent performs one, the gateway emits a `uiEvent` (presence),
 * never a domain event. View state is presence, never document or log (design D invariant 6).
 */
import type { DomainEventType } from '../types/domain-events';

/** How a command is performed: `narrated` glides a visible cursor and highlights each step; `instant` does not. */
export type UiPerformance = 'instant' | 'narrated';
export const UI_PERFORMANCES: readonly UiPerformance[] = ['instant', 'narrated'];

/** The registry tool (and the domain events it declares) a command's effect equals. */
export interface UiCommandEffect {
  tool: string;
  emits: readonly DomainEventType[];
}

/** How a performed command is undone: by a registry tool, not at all, or it changed only the view. */
export type UiCommandUndo = { kind: 'tool'; tool: string } | { kind: 'none' } | { kind: 'view-only' };

/**
 * What a command needs on screen before it can act (the navigation runs them in this order):
 *  - `workstation`: the Compose workstation is mounted;
 *  - `scene`: `args.sceneId` is the scene Compose shows (switches the scene the way a click does);
 *  - `panel`: `args.panelId` is open (opens the accordion section);
 *  - `row`: the row of `args.trackId` is rendered and scrolled into view.
 */
export type UiRequirement = 'workstation' | 'scene' | 'panel' | 'row';

export interface UiArgProperty {
  type: 'string' | 'number' | 'boolean';
  description: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
}

export interface UiArgsSchema {
  type: 'object';
  properties: Record<string, UiArgProperty>;
  required?: readonly string[];
}

export interface UiCommandDescriptor {
  /** `ui.<noun>.<verb>`. */
  id: string;
  title: string;
  /** Agent-facing description (becomes the tool description). */
  description: string;
  args: UiArgsSchema;
  requires: readonly UiRequirement[];
  /** The registry tool this command's effect equals; null = no document change through a tool (uiEvent). */
  effect: UiCommandEffect | null;
  undo: UiCommandUndo;
  /** Narration template; `{arg}` is replaced with the argument's value. */
  narration: string;
  /** Exposed to agents as a registry tool. Local-only gestures (native edit, OS dialogs) are false. */
  agent: boolean;
  /** How long the gateway waits for the renderer to perform it. A transport bound, never a musical value. */
  timeoutMs: number;
}

const TRACK_ID: UiArgProperty = {
  type: 'string',
  description: "The track's DB id (tracks.id, the row's data-track-db-id). Engine ids are accepted too (data-track-id).",
};
const SCENE_ID: UiArgProperty = { type: 'string', description: "The scene's DB id (loop_sections.id)." };
const PANEL_ID: UiArgProperty = {
  type: 'string',
  description: "The panel's section id: a plugin id (e.g. '@signalsandsorcery/drum-generator') or a system section ('scenes', 'chords').",
};
const DECK_ID: UiArgProperty = { type: 'string', description: 'The deck.', enum: ['loop-a', 'loop-b'] };

/** Default UI timeout: navigation + a narrated glide per step. */
const UI_STEP_TIMEOUT_MS = 15_000;
/** Generating waits for the panel's generating state to clear (an LLM round trip). */
const UI_GENERATE_TIMEOUT_MS = 240_000;

/** The ★M0 core catalogue. */
export const CORE_UI_COMMANDS: readonly UiCommandDescriptor[] = [
  {
    id: 'ui.scene.select',
    title: 'Select scene',
    description:
      'Select a scene in Compose the way a click on its card does (the scene is activated). Visible: the cursor glides to the scene card when performed narrated.',
    args: { type: 'object', properties: { sceneId: SCENE_ID }, required: ['sceneId'] },
    requires: ['workstation', 'panel'],
    effect: { tool: 'scene_activate', emits: ['scene:activated'] },
    undo: { kind: 'tool', tool: 'scene_activate' },
    narration: 'Selecting scene {sceneId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.scene.create',
    title: 'Create scene',
    description: "Create a new scene the way the scene list's + button does.",
    args: { type: 'object', properties: {} },
    requires: ['workstation', 'panel'],
    effect: { tool: 'scene_create', emits: ['scene:created'] },
    undo: { kind: 'tool', tool: 'scene_delete' },
    narration: 'Creating a scene',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.panel.open',
    title: 'Open panel',
    description: "Open a panel's section in Compose (the accordion header click). View only.",
    args: { type: 'object', properties: { panelId: PANEL_ID }, required: ['panelId'] },
    requires: ['workstation'],
    effect: null,
    undo: { kind: 'view-only' },
    narration: 'Opening {panelId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.panel.close',
    title: 'Close panel',
    description: "Close a panel's section in Compose. View only.",
    args: { type: 'object', properties: { panelId: PANEL_ID }, required: ['panelId'] },
    requires: ['workstation'],
    effect: null,
    undo: { kind: 'view-only' },
    narration: 'Closing {panelId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.track.reveal',
    title: 'Reveal track',
    description:
      "Bring a track into view in Compose: its scene selected (a scene switch, as a click on its card: audible on deck A when it plays), its panel opened, its row scrolled to and focused. View and scene selection; no document change.",
    args: {
      type: 'object',
      properties: {
        trackId: TRACK_ID,
        sceneId: { ...SCENE_ID, description: "The track's home scene (optional: switched to first)." },
        panelId: { ...PANEL_ID, description: 'The panel owning the track (optional; found from the row otherwise).' },
        pulse: { type: 'boolean', description: 'Pulse the focus mark once on arrival (default: when narrated).' },
      },
      required: ['trackId'],
    },
    requires: ['workstation', 'scene', 'panel', 'row'],
    effect: null,
    undo: { kind: 'view-only' },
    narration: 'Finding track {trackId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.track.fader.set',
    title: 'Set track fader',
    description:
      "Move a track's volume fader in its panel row (0..1, the same linear fader dsl_track_volume takes). Narrated, the fader animates over 300 ms.",
    args: {
      type: 'object',
      properties: {
        trackId: TRACK_ID,
        value: { type: 'number', description: 'Fader position 0 (silent) .. 1 (top of the fader).', minimum: 0, maximum: 1 },
      },
      required: ['trackId', 'value'],
    },
    requires: ['workstation', 'row'],
    effect: { tool: 'dsl_track_volume', emits: ['track:volume-changed'] },
    undo: { kind: 'tool', tool: 'dsl_track_volume' },
    narration: 'Setting the fader of {trackId} to {value}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.track.mute',
    title: 'Mute track',
    description: "Click a track's M button in its panel row. `muted` sets the state (no click when it already is); omitted toggles.",
    args: {
      type: 'object',
      properties: { trackId: TRACK_ID, muted: { type: 'boolean', description: 'The wanted state; omitted = toggle.' } },
      required: ['trackId'],
    },
    requires: ['workstation', 'row'],
    effect: { tool: 'dsl_track_mute', emits: ['track:mute-changed'] },
    undo: { kind: 'tool', tool: 'dsl_track_mute' },
    narration: 'Muting {trackId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.track.solo',
    title: 'Solo track',
    description: "Click a track's S button in its panel row. `soloed` sets the state (no click when it already is); omitted toggles.",
    args: {
      type: 'object',
      properties: { trackId: TRACK_ID, soloed: { type: 'boolean', description: 'The wanted state; omitted = toggle.' } },
      required: ['trackId'],
    },
    requires: ['workstation', 'row'],
    effect: { tool: 'dsl_track_solo', emits: ['track:solo-changed'] },
    undo: { kind: 'tool', tool: 'dsl_track_solo' },
    narration: 'Soloing {trackId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.panel.prompt.type',
    title: 'Type a prompt',
    description:
      "Type into a panel's prompt field (a track row's, or the panel's first when trackId is omitted). Narrated, 30 ms per character.",
    args: {
      type: 'object',
      properties: {
        panelId: PANEL_ID,
        text: { type: 'string', description: 'The prompt text (replaces what the field holds).' },
        trackId: { ...TRACK_ID, description: 'The row whose prompt to type into (optional).' },
      },
      required: ['panelId', 'text'],
    },
    requires: ['workstation', 'panel'],
    effect: null,
    undo: { kind: 'none' },
    narration: 'Typing a prompt in {panelId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.panel.generate.click',
    title: 'Click Create',
    description:
      "Click a panel row's Create (generate) button and wait until the row stops generating; narrated, the cursor parks on the button meanwhile.",
    args: {
      type: 'object',
      properties: { panelId: PANEL_ID, trackId: { ...TRACK_ID, description: 'The row to generate (optional: the first row).' } },
      required: ['panelId'],
    },
    requires: ['workstation', 'panel'],
    effect: null,
    undo: { kind: 'none' },
    narration: 'Generating in {panelId}',
    agent: true,
    timeoutMs: UI_GENERATE_TIMEOUT_MS,
  },
  {
    id: 'ui.chords.preview',
    title: 'Listen to the chords',
    description:
      "Press Preview under the chords of the scene on screen: they are played once on a piano, one attack per bar, beside whatever the deck plays. Nothing is written. `playing` sets the state (no click when it already is); omitted toggles.",
    args: { type: 'object', properties: { playing: { type: 'boolean', description: 'true = play, false = stop; omitted = toggle.' } } },
    requires: ['workstation', 'panel'],
    effect: null,
    undo: { kind: 'view-only' },
    narration: 'Listening to the chords',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.deck.play',
    title: 'Play deck',
    description: "Press the deck's Play button (runDeckPlay, the only play path). No-op when the deck already plays.",
    args: { type: 'object', properties: { deckId: DECK_ID } },
    requires: ['workstation'],
    effect: { tool: 'deck_play', emits: [] },
    undo: { kind: 'tool', tool: 'deck_stop' },
    narration: 'Playing {deckId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.deck.stop',
    title: 'Stop deck',
    description: "Press the deck's Stop button. No-op when the deck is stopped.",
    args: { type: 'object', properties: { deckId: DECK_ID } },
    requires: ['workstation'],
    effect: { tool: 'deck_stop', emits: [] },
    undo: { kind: 'none' },
    narration: 'Stopping {deckId}',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  // ── S-419 (D-223): the transport the Space key drives, as commands every surface shares ──────────────────────────
  {
    id: 'ui.transport.toggle',
    title: 'Play / stop',
    description:
      "Play or stop the active row, as the Space key does: 'arrangement' = the local arrangement (its Play/Stop button), 'scene' = the selected scene on loop-a (the deck's Play button). context auto (default) = the row the person last clicked or focused (ui_view_state.transportContext). Starting either one stops the other (D-039, the engine's one-owner handoff).",
    args: {
      type: 'object',
      properties: {
        context: { type: 'string', description: "Which transport: auto (the active row), 'arrangement' or 'scene'.", enum: ['auto', 'arrangement', 'scene'] },
      },
    },
    requires: [],
    effect: null,
    undo: { kind: 'none' },
    narration: 'Play / stop',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.arrangement.play',
    title: 'Play arrangement',
    description:
      "Press the arrangement row's Play (its button's path: Play waits for the arrangement's audio prep and starts by itself, S-176/S-192; refused while a freeze runs, S-255). No-op when it already plays or a Play is queued.",
    args: { type: 'object', properties: {} },
    requires: [],
    effect: { tool: 'arrangement_play', emits: [] },
    undo: { kind: 'tool', tool: 'arrangement_stop' },
    narration: 'Playing the arrangement',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.arrangement.stop',
    title: 'Stop arrangement',
    description: "Press the arrangement row's Stop; it also cancels a queued Play (S-192). Safe when it is already stopped.",
    args: { type: 'object', properties: {} },
    requires: [],
    effect: { tool: 'arrangement_stop', emits: [] },
    undo: { kind: 'none' },
    narration: 'Stopping the arrangement',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.arrangement.toggle',
    title: 'Play / stop arrangement',
    description:
      "The arrangement row's Play/Stop button: stops a playing arrangement or cancels a queued Play (S-192), else plays (never during a freeze, S-255).",
    args: { type: 'object', properties: {} },
    requires: [],
    effect: null,
    undo: { kind: 'none' },
    narration: 'Play / stop the arrangement',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    // D-505 (D-499 headless): the arranger row's show / hide, the way its toggle does (a fresh window starts closed).
    id: 'ui.arranger.setOpen',
    title: 'Show / hide the arranger',
    description:
      "Show or hide the arrangement row (the arranger) the way its show / hide toggle does. `open` sets the state (no click when it already is); omitted toggles. A fresh window starts with the arranger closed. View only.",
    args: { type: 'object', properties: { open: { type: 'boolean', description: 'The wanted state; omitted = toggle.' } } },
    requires: ['workstation'],
    effect: null,
    undo: { kind: 'view-only' },
    narration: 'Showing / hiding the arranger',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
  {
    id: 'ui.scene.playToggle',
    title: 'Play / stop selected scene',
    description:
      "Play or stop the selected scene on loop-a (the deck's Play button; double Space). sceneId selects that scene first (the way a click on its card does) and plays it. `playing` sets the state (no click when it already is); omitted toggles.",
    args: {
      type: 'object',
      properties: {
        sceneId: { ...SCENE_ID, description: "The scene to play (optional: the selected scene). The scene's DB id (loop_sections.id)." },
        playing: { type: 'boolean', description: 'The wanted state; omitted = toggle.' },
      },
    },
    requires: [],
    effect: null,
    undo: { kind: 'none' },
    narration: 'Play / stop the selected scene',
    agent: true,
    timeoutMs: UI_STEP_TIMEOUT_MS,
  },
];

/** The observation tools (registry, readOnly), answered by the renderer or the window. */
export const UI_OBSERVATION_TOOLS = ['ui_view_state', 'ui_find', 'ui_screenshot'] as const;
export type UiObservationTool = (typeof UI_OBSERVATION_TOOLS)[number];

/** `ui.scene.select` → `ui_scene_select`; a camelCase word is snake-cased (`ui.scene.playToggle` → `ui_scene_play_toggle`). */
export function toolNameForCommand(commandId: string): string {
  return commandId.replace(/\./g, '_').replace(/[A-Z]/g, (m: string): string => `_${m.toLowerCase()}`);
}

/** `ui.scene.select` → `ui scene select`; a camelCase word is kebab-cased (`ui.scene.playToggle` → `ui scene play-toggle`). */
export function cliCommandForCommand(commandId: string): string {
  return commandId
    .split('.')
    .map((word: string): string => word.replace(/[A-Z]/g, (m: string): string => `-${m.toLowerCase()}`))
    .join(' ');
}

/** The narration line for a performed command (`{arg}` placeholders filled). */
export function narrate(descriptor: Pick<UiCommandDescriptor, 'narration'>, args: Record<string, unknown>): string {
  return descriptor.narration.replace(/\{(\w+)\}/g, (_m: string, key: string): string => {
    const value = args[key];
    return value === undefined || value === null ? '' : String(value);
  });
}

/** Validate `args` against a descriptor's schema. Returns the first problem, or null. */
export function validateUiArgs(descriptor: UiCommandDescriptor, args: Record<string, unknown>): string | null {
  for (const key of descriptor.args.required ?? []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') return `'${key}' is required`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = descriptor.args.properties[key];
    if (!prop || value === undefined) continue;
    if (typeof value !== prop.type) return `'${key}' must be a ${prop.type}`;
    if (prop.enum && !prop.enum.includes(String(value))) return `'${key}' must be one of ${prop.enum.join(', ')}`;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return `'${key}' must be finite`;
      if (prop.minimum !== undefined && value < prop.minimum) return `'${key}' must be ≥ ${prop.minimum}`;
      if (prop.maximum !== undefined && value > prop.maximum) return `'${key}' must be ≤ ${prop.maximum}`;
    }
  }
  return null;
}

export function findCoreCommand(commandId: string): UiCommandDescriptor | undefined {
  return CORE_UI_COMMANDS.find((c: UiCommandDescriptor): boolean => c.id === commandId);
}
