/**
 * One readiness rule for the workstation, asked per action.
 *
 * The status pill asks "can everything work?" (`systemsNotReady`). Each guarded action asks only "can this action
 * work?" (`notReadyFor`): a scene edit needs the project document, not the synth, so a host without the synth, its
 * presets or the audio tools still adds, copies, switches and deletes scenes. A DAW opens and edits a project whose
 * plug-in is missing; only what needs that plug-in's sound fails (D-1013).
 *
 * Before, one flag guarded every action: with the synth presets missing no scene could be copied.
 */

type InstallState = 'checking' | 'installed' | 'not_installed' | 'error';

export interface ReadinessInput {
  /** The synth of a new track loads: the built-in one, or Surge XT. */
  synthLoadable: boolean;
  /** Surge XT loads, which the tracks of a saved song may use (absent: as `synthLoadable`). */
  surgeLoadable?: boolean;
  /** True while the synth is still being looked for or installed. */
  synthPending: boolean;
  presets: { status: InstallState; error?: string };
  audioTool: { status: InstallState; error?: string };
  engine: { status: 'checking' | 'running' | 'stopped' | 'error' | 'starting'; error?: string };
}

export interface SystemsNotReady {
  /** Words for the user. */
  reason: string;
  /** True when the system is still starting or being checked, so waiting is the remedy. */
  waiting: boolean;
}

/**
 * What an action can need, in the order the first unmet one is named.
 *
 * `document` is the open project's document (open, edit, undo, save). Today it is met exactly when the engine
 * runs: on Desktop the document lives in the engine process, and Web has not been run without Web Audio.
 */
export type Need = 'document' | 'engine' | 'synth' | 'presets' | 'audioTools';

const NEED_ORDER: readonly Need[] = ['document', 'engine', 'synth', 'presets', 'audioTools'];

interface ActionNeeds {
  /** Without these the action is refused, with the reason. */
  requires: readonly Need[];
  /** Without these the action still runs, and the caller says what will not sound or apply. */
  degrade: readonly Need[];
}

const actions = <T extends Record<string, ActionNeeds>>(table: T): T => table;

/** What each action really needs. An export never runs degraded: it never silently drops a part. */
export const ACTION_NEEDS = actions({
  'scene.add': { requires: ['document'], degrade: [] },
  'scene.delete': { requires: ['document'], degrade: [] },
  'scene.duplicate': { requires: ['document'], degrade: [] },
  'scene.switch': { requires: ['document'], degrade: ['engine'] },
  'scene.rename': { requires: ['document'], degrade: [] },
  'scene.setLength': { requires: ['document'], degrade: [] },
  'scene.setChordsOrKey': { requires: ['document'], degrade: [] },
  'transition.createScene': { requires: ['document'], degrade: ['engine'] },
  'project.setTempo': { requires: ['document'], degrade: ['engine'] },
  'mixer.setVolumePanMuteSolo': { requires: ['document'], degrade: ['engine'] },
  'track.addSynth': { requires: ['document'], degrade: ['synth', 'presets'] },
  // What the panels add, as the host does it: a track of samples plays in the engine's own sampler; a panel that loads
  // the synth gets no track without it, and picks its sound from the presets.
  'track.addSampler': { requires: ['document'], degrade: ['engine'] },
  'track.addWithSynth': { requires: ['document', 'synth', 'presets'], degrade: [] },
  'track.setPreset': { requires: ['document'], degrade: ['synth', 'presets'] },
  'track.editNotes': { requires: ['document'], degrade: [] },
  'audio.import': { requires: ['document', 'audioTools'], degrade: [] },
  // The engine records, stores the take and puts it on its track; no synth, preset or audio tool has a part in it.
  'audio.record': { requires: ['document', 'engine'], degrade: [] },
  // A track that uses the synth has its sound in the project: Play needs no preset.
  'transport.play': { requires: ['document', 'engine'], degrade: ['synth'] },
  'preset.audition': { requires: ['engine', 'synth', 'presets'], degrade: [] },
  'render.freezeOrBounce': { requires: ['document', 'engine', 'synth', 'presets'], degrade: [] },
  'export.audioOrPlayable': { requires: ['document', 'engine', 'synth', 'presets'], degrade: [] },
  'project.openAndLoad': { requires: ['document'], degrade: ['engine', 'synth', 'presets'] },
  'project.saveOrSaveAs': { requires: ['document'], degrade: [] },
  'history.undoRedo': { requires: ['document'], degrade: [] },
  'generate.midiOrChords': { requires: ['document'], degrade: ['engine', 'synth', 'presets'] },
});

export type ReadinessAction = keyof typeof ACTION_NEEDS;

/** What a built-in panel needs before it may add to the scene. A panel that is not named here never asks. */
export const PANEL_NEEDS: Readonly<Record<string, ReadinessAction>> = {
  '@signalsandsorcery/drum-generator': 'track.addSampler',
  '@signalsandsorcery/instrument-generator': 'track.addSampler',
  '@signalsandsorcery/synth-generator': 'track.addWithSynth',
  '@signalsandsorcery/bass-generator': 'track.addWithSynth',
  '@signalsandsorcery/ensemble-generator': 'track.addWithSynth',
  '@signalsandsorcery/arp-generator': 'track.addWithSynth',
  '@signalsandsorcery/pad-generator': 'track.addWithSynth',
  '@signalsandsorcery/loops': 'audio.import',
  '@signalsandsorcery/prompt2audio': 'audio.import',
  '@signalsandsorcery/stems': 'audio.import',
  '@signalsandsorcery/text2voice-generator': 'audio.import',
  '@signalsandsorcery/recorder': 'audio.record',
};

/** The words of a sentence, lower case, without a plural "s": enough to see that one sentence repeats another. */
function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).map((word) => word.replace(/s$/, ''));
}

/** Add the cause a status carries, unless it only says the same thing again ("Audio tool not installed"). */
function withDetail(words: string, detail: string | undefined): string {
  const extra = detail?.trim();
  if (!extra) return words;
  const said = new Set(wordsOf(words));
  return wordsOf(extra).every((word) => said.has(word)) ? words : `${words} ${extra}`;
}

function installNotReady(name: string, state: { status: InstallState; error?: string }): SystemsNotReady | null {
  switch (state.status) {
    case 'installed':
      return null;
    case 'checking':
      return { reason: `${name} are still being checked.`, waiting: true };
    case 'not_installed':
      return { reason: withDetail(`${name} are not installed.`, state.error), waiting: false };
    case 'error':
      return { reason: withDetail(`${name} could not be checked.`, state.error), waiting: false };
  }
}

function engineNotReady(engine: ReadinessInput['engine']): SystemsNotReady | null {
  switch (engine.status) {
    case 'running':
      return null;
    case 'checking':
    case 'starting':
      return { reason: 'The audio engine is still starting.', waiting: true };
    case 'stopped':
      return { reason: engine.error?.trim() || 'The audio engine is stopped.', waiting: false };
    case 'error':
      return { reason: engine.error?.trim() || 'The audio engine reported an error.', waiting: false };
  }
}

/** Why one need is unmet, or `null` when it is met. */
export function needNotReady(need: Need, input: ReadinessInput): SystemsNotReady | null {
  switch (need) {
    case 'document':
    case 'engine':
      return engineNotReady(input.engine);
    case 'synth':
      if (input.synthLoadable) return null;
      return input.synthPending
        ? { reason: 'The synth is still being set up.', waiting: true }
        : { reason: 'The synth could not be loaded.', waiting: false };
    case 'presets':
      return installNotReady('The synth presets', input.presets);
    case 'audioTools':
      return installNotReady('The audio tools', input.audioTool);
  }
}

function firstUnmet(needs: readonly Need[], input: ReadinessInput): SystemsNotReady | null {
  for (const need of NEED_ORDER) {
    const unmet = needs.includes(need) ? needNotReady(need, input) : null;
    if (unmet) return unmet;
  }
  return null;
}

/** Why the workstation cannot do everything yet, or `null` when it can. The first unmet need wins. */
export function systemsNotReady(input: ReadinessInput): SystemsNotReady | null {
  return firstUnmet(NEED_ORDER, input);
}

/** Why `action` cannot run yet, or `null` when it can. The first unmet need it requires wins. */
export function notReadyFor(action: ReadinessAction, input: ReadinessInput): SystemsNotReady | null {
  const needs: ActionNeeds = ACTION_NEEDS[action];
  return firstUnmet(needs.requires, input);
}

const NOT_READY_WORDS = 'Not all systems are connected yet. Try again in a moment.';

/**
 * A guard's answer: the words that refuse `action`, or `null` when it may run. A provider that carries only the
 * one rule (no `readiness`) refuses every action alike, as before.
 */
export function refusalFor(
  action: ReadinessAction,
  connection: { readiness?: ReadinessInput; isAllSystemsConnected: boolean; notReady?: SystemsNotReady | null },
): string | null {
  if (connection.readiness) return notReadyFor(action, connection.readiness)?.reason ?? null;
  return connection.isAllSystemsConnected ? null : connection.notReady?.reason ?? NOT_READY_WORDS;
}

/** The unmet needs `action` runs without: the caller runs the action and says what will not sound or apply. */
export function degradedFor(action: ReadinessAction, input: ReadinessInput): Need[] {
  const needs: ActionNeeds = ACTION_NEEDS[action];
  return NEED_ORDER.filter(need => needs.degrade.includes(need) && needNotReady(need, input) !== null);
}

/** After Play: how many Surge XT tracks are not heard because it is missing, and why; null when all are. */
export function silentTracksNotice(synthTracks: number, input: ReadinessInput): [title: string, reason: string] | null {
  const theirs = { ...input, synthLoadable: input.surgeLoadable ?? input.synthLoadable };
  const missing = degradedFor('transport.play', theirs).map((need) => needNotReady(need, theirs)?.reason).join(' ');
  return missing && synthTracks > 0 ? [`${synthTracks} synth track${synthTracks === 1 ? ' is' : 's are'} silent`, missing] : null;
}
