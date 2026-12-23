/**
 * The words and the settings of a panel's row: what the musician types into it and, for the arpeggiator, pad and
 * ensemble panels, the controls beside it. The panels keep them with the scene (`track:<id>:prompt`,
 * `track:<id>:arpConfig`, ...); the next Generate reads them.
 */

import type { ToolDefinition } from '../../shared/types/tool-registry.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** What a setting may be: a whole number within bounds, one of some words, or on and off. */
export type PanelSetting = { min: number; max: number } | readonly string[] | 'switch';
export interface PanelFamily {
  /** The key of the settings, on the group's first track. */
  configKey?: string;
  /** The key that says which group a track is in, and its place there. */
  voiceKey?: string;
  settings: Readonly<Record<string, PanelSetting>>;
  /** What the panel shows before anything is stored. */
  first: Readonly<Record<string, unknown>>;
}

/** Which styles an ensemble has depends on its instruments; the first is taken when the old one is not among them. */
export const ENSEMBLE_STYLES: Readonly<Record<string, readonly string[]>> = {
  strings: ['counterpoint', 'chorale', 'interlock'],
  horns: ['stabs', 'riffs', 'unison'],
  winds: ['chorale', 'counterpoint', 'interlock'],
};

const WORDS_ONLY: PanelFamily = { settings: {}, first: {} };
/** By plugin id. The panels own these rules; the test compares them with the panels' own source. */
export const PANEL_FAMILIES: Readonly<Record<string, PanelFamily>> = {
  '@signalsandsorcery/arp-generator': {
    configKey: 'arpConfig', voiceKey: 'arpVoice',
    settings: { voiceCount: { min: 1, max: 4 }, rate: ['1/4', '1/8', '1/16'], split: ['vertical', 'horizontal'], linkSounds: 'switch' },
    first: { voiceCount: 2, rate: '1/16', split: 'vertical', linkSounds: false },
  },
  '@signalsandsorcery/pad-generator': {
    configKey: 'padConfig', voiceKey: 'padVoice',
    settings: {
      voiceCount: { min: 1, max: 4 }, duration: ['whole', 'half', 'rhythmic'],
      patternId: ['front-half', 'back-half', 'pulsing-quarters', 'offbeat-stabs', 'long-short'],
      voicing: ['full', 'partial'], rests: ['off', 'sparse', 'half-bar'],
    },
    first: { voiceCount: 2, duration: 'whole', patternId: 'front-half', voicing: 'full', rests: 'off' },
  },
  '@signalsandsorcery/ensemble-generator': {
    configKey: 'ensembleConfig', voiceKey: 'ensembleVoice',
    settings: {
      voiceCount: { min: 2, max: 6 }, instrumentation: ['strings', 'horns', 'winds'],
      style: ['counterpoint', 'chorale', 'interlock', 'stabs', 'riffs', 'unison'], linkSounds: 'switch',
    },
    first: { voiceCount: 5, instrumentation: 'strings', style: 'counterpoint', linkSounds: false },
  },
  '@signalsandsorcery/bass-generator': { ...WORDS_ONLY, voiceKey: 'bassVoice' },
  '@signalsandsorcery/synth-generator': WORDS_ONLY,
  '@signalsandsorcery/drum-generator': WORDS_ONLY,
  '@signalsandsorcery/instrument-generator': WORDS_ONLY,
};

const track = { type: 'string', aliases: ['trackId', 'trackGuid'], description: 'Any track of the row or group (name or id).' } as const;

export const panel_settings_get: ToolDefinition = {
  name: 'panel_settings_get',
  scope: 'scene',
  readOnly: true,
  deferLoading: true,
  cli: { command: 'panel settings', examples: ['sas run panel_settings_get -p track="Arp 1"'] },
  description: `Read what a panel's row says and how it is set: its words, and for an arp, a pad or an ensemble the controls beside them (voices, rate, split, duration, pattern, voicing, rests, instruments, style).

WHEN TO USE: before panel_settings_set, or to tell the user what a part was asked to be.
INPUTS: track (required: any track of the row or group).
OUTPUTS: { changes: { prompt, settings, choices, stored } }. stored=false: nothing is set yet, Generate still takes hints from the words ("3 voices").`,
  inputSchema: { type: 'object', properties: { track }, required: ['track'] },
  async handler() {
    throw new LegacyDatabaseRetiredError('panel_settings_get');
  },
};

export const panel_settings_set: ToolDefinition = {
  name: 'panel_settings_set',
  scope: 'scene',
  deferLoading: true,
  emits: [],
  emitsNone: 'a panel reads its rows and their settings again after every tool',
  cli: { command: 'panel set', examples: ['sas run panel_settings_set -p track="Arp 1" -p rate=1/8 -p voiceCount=3', 'sas run panel_settings_set -p track=Pad -p prompt="slow warm swell"'] },
  description: `Change the words of a panel's row or the controls beside them, as on the page. The notes stay as they are until the part is generated again; linkSounds works at once.

WHEN TO USE: "make the arp eighths", "three pad patches", "the ensemble should be horns".
WHEN NOT TO USE: for the notes themselves, or a sound (dsl_shuffle_preset).
INPUTS: track (required: any track of the row or group), and at least one of: prompt (every panel); voiceCount (arp and pad 1-4, ensemble 2-6); rate (1/4, 1/8, 1/16) and split (vertical, horizontal) for an arp; duration (whole, half, rhythmic), patternId (with rhythmic), voicing (full, partial) and rests (off, sparse, half-bar) for a pad; instrumentation (strings, horns, winds) and style for an ensemble; linkSounds (arp, ensemble): a sound change on one voice goes to all.
OUTPUTS: { changes: { prompt, settings } } as they are now. A setting the panel does not have is refused, and nothing is changed.`,
  inputSchema: {
    type: 'object',
    properties: {
      track,
      prompt: { type: 'string', description: 'The words of the row.' },
      voiceCount: { type: 'number', description: 'Voices or patches: arp and pad 1-4, ensemble 2-6.' },
      rate: { type: 'string', description: 'Arp: 1/4, 1/8 or 1/16.' },
      split: { type: 'string', description: 'Arp: vertical (bands of pitch) or horizontal (bars in turn).' },
      duration: { type: 'string', description: 'Pad: whole, half or rhythmic.' },
      patternId: { type: 'string', description: 'Pad, with duration rhythmic: front-half, back-half, pulsing-quarters, offbeat-stabs or long-short.' },
      voicing: { type: 'string', description: 'Pad: full or partial.' },
      rests: { type: 'string', description: 'Pad: off, sparse or half-bar.' },
      instrumentation: { type: 'string', description: 'Ensemble: strings, horns or winds.' },
      style: { type: 'string', description: 'Ensemble: counterpoint, chorale, interlock (strings, winds); stabs, riffs, unison (horns).' },
      linkSounds: { type: 'boolean', description: 'Arp, ensemble: a sound change on one voice goes to all.' },
    },
    required: ['track'],
  },
  async handler() {
    throw new LegacyDatabaseRetiredError('panel_settings_set');
  },
};

export const panelGroupTools: ToolDefinition[] = [panel_settings_get, panel_settings_set];
