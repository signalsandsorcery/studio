/**
 * S-496 (red team B2, re-read NB1; ADR 0006 D27 *The undo class*; mgmt's ruling per D-314: "undo covers the music,
 * not the panel's own bookkeeping"): the undo class of EVERY panel-data key on a project of the engine core, as an
 * explicit table. The class is stored with the key's entry in the package and a write of the other class is refused
 * `INVALID_PARAMS /undo`, so a wrong entry is permanent per package (the writer recovers from a drift once: NS1).
 *
 *   - `undo: true`: the music a panel holds (configs, voice metadata, words, melodies, prompts, fills, fades).
 *   - `undo: false`: the panel's own bookkeeping: consent answers, view state, drafts, transcripts, task ledgers,
 *     preferences, caches, digests, histories, signatures, sync and one-shot flags.
 *   - A key name matches an entry when it IS the entry's name or ends in `:<name>` (track keys `track:<id>:<name>`,
 *     group keys `track:<groupId>:<name>`, reading keys `…:<name>`).
 *   - A runtime key in no entry is undoable (the D27 default) and is logged once.
 *
 * The guard (`core-app-data-rework.s496.test.ts`) scans the panel packages, the SDK, recorder and mix-assets for every
 * key they can pass to `setSceneData` / `setProjectData` (key constants, literal names, the static parts of template
 * keys and key-builder arguments) and fails on any name this table does not list.
 */

export interface UndoLedgerEntry {
  name: string;
  undo: boolean;
  why: string;
}

const MUSIC = (name: string, why: string): UndoLedgerEntry => ({ name, undo: true, why });
const BOOK = (name: string, why: string): UndoLedgerEntry => ({ name, undo: false, why });

export const CORE_DATA_UNDO_LEDGER: readonly UndoLedgerEntry[] = [
  // SDK panel core
  MUSIC('prompt', 'the generation prompt the user typed'),
  BOOK('soundHistory', 'a history of sounds tried (bookkeeping)'),
  BOOK('groupUi', 'view state: a group card collapsed or open'),
  MUSIC('fade', 'a layer fade'),
  MUSIC('crossfade', 'a crossfade between layers'),
  BOOK('transitionDesigner:draft', 'a draft'),
  BOOK('collapsed', 'view state'),
  BOOK('ui', 'view state'),
  // S-649 (sas-engine-core ADR 0006 D34(d), Q3): a panel's row order, never undone (v1 never undid a row drag)
  BOOK('panelTrackOrder', "view state: the panel's own track row order"),
  BOOK('draft', 'a draft'),
  // animate (S-592: the host stores them as the Animate panel's scene data, plugin-host-mixins/animate.ts, core-animate.ts)
  MUSIC('animate', "the animations the user set (the panel's specs)"),
  BOOK('animatePushState', 'which slots each animation last pushed (a derived record; a refresh regenerates it)'),
  // arpeggiator, bass, ensemble, pad
  MUSIC('arpConfig', 'arpeggiator settings'),
  MUSIC('arpVoice', 'voice metadata'),
  MUSIC('bassVoice', 'voice metadata'),
  MUSIC('ensembleConfig', 'ensemble settings'),
  MUSIC('ensembleVoice', 'voice metadata'),
  MUSIC('padConfig', 'pad settings'),
  MUSIC('padVoice', 'voice metadata'),
  // chat
  BOOK('chat.conversation.v1', 'a transcript'),
  BOOK('chat.taskLedger', 'a task ledger'),
  BOOK('chat.preferences.v1', 'preferences'),
  // drum
  MUSIC('fill', 'a drum fill'),
  MUSIC('hatSource', 'an authored hat pattern'),
  MUSIC('tomSource', 'an authored tom pattern'),
  BOOK('hat:groupSig', 'a signature (bookkeeping)'),
  BOOK('tom:groupSig', 'a signature (bookkeeping)'),
  // freesound, livecode, mix-assets
  MUSIC('freesound', 'the provenance of an imported sound'),
  MUSIC('samplePath', 'the sample a track plays (D27: imported embedded)'),
  BOOK('freesound:libraryIndex', 'a cache (library index)'),
  MUSIC('livecode:doc', 'the live-code document'),
  MUSIC('livecodeLayer', 'a live-code layer'),
  MUSIC('mixAsset', 'the mix asset a track uses'),
  // S-637: the host's own audio-clip edit keys on a track (core-audio-clip-edit.ts): the raw file (a package blob it
  // pins), its cue points and the trim window are the music; an undo of a trim restores them with the clip
  MUSIC('raw_audio', 'the untrimmed source a trim cuts from (the package blob)'),
  MUSIC('raw_audio_file_path', 'the untrimmed source path a migrated project kept'),
  MUSIC('raw_cue_points', 'the raw file\'s beats and downbeat'),
  MUSIC('trim_window', 'the committed trim window'),
  BOOK('roundRobin', 'a round-robin counter (bookkeeping)'),
  // synthv
  MUSIC('synthvConfig', 'SynthV settings'),
  MUSIC('synthvVoice', 'voice metadata'),
  MUSIC('synthvWords', 'the words'),
  MUSIC('synthvMelody', 'the melody'),
  MUSIC('synthvStanzas', 'the stanzas'),
  MUSIC('synthvLyricSheet', 'the lyric sheet'),
  MUSIC('synthvSheetMelodyEdit', 'a melody edit'),
  MUSIC('synthvTake', 'the chosen take'),
  MUSIC('synthvVocalSetup', 'the vocal setup'),
  MUSIC('synthvLyricBible', 'the story bible the user wrote'),
  MUSIC('synthvLyricPack', 'the lyric pack'),
  MUSIC('synthvLyricContext', 'the lyric context the user chose'),
  MUSIC('synthvLyricPins', 'the lines the user pinned'),
  BOOK('synthvLyricBibleConsent', 'a consent answer (D27: lyric-consent.ts)'),
  BOOK('synthvLyricContextDigest', 'a digest (cache)'),
  BOOK('synthvLyricContextUsed', 'a usage record (bookkeeping)'),
  BOOK('synthvLyricChat', 'a transcript'),
  BOOK('synthvSynced', 'a sync flag'),
  BOOK('synthvPulse', 'a cache (pulse analysis)'),
  BOOK('a:synthvPulse', 'a cache (pulse analysis)'),
  BOOK('synthvKnownVoices', 'a cache (known voices)'),
  BOOK('synthvForceMelody', 'a one-shot generation flag'),
  BOOK('synthvForceWords', 'a one-shot generation flag'),
  // text2voice
  MUSIC('text2voiceConfig', 'text2voice settings'),
  MUSIC('text2voiceVoice', 'voice metadata'),
  MUSIC('text2voiceWords', 'the words'),
  MUSIC('text2voiceMelody', 'the melody'),
  MUSIC('text2voiceLyricPack', 'the lyric pack'),
  BOOK('text2voice.previewCache', 'a cache'),
  BOOK('text2voiceForceMelody', 'a one-shot generation flag'),
  BOOK('text2voiceForceWords', 'a one-shot generation flag'),
  // S-639 B3: the host's record of a synth track's preset (core-plugin-hosting.ts shufflePreset /
  // applySurgeFxpPreset / persistTrackPresetState, dsl_set_preset): undone with the state it labels
  MUSIC('presetId', "the stable Simulacrum preset id the track plays"),
  MUSIC('similarAnchorPresetId', "the pinned anchor preset id for Similar shuffle on the track"),
  MUSIC('presetName', "the name of the synth preset the track plays"),
  MUSIC('presetCategory', "the category of the synth preset the track plays"),
  // S-871 P3a: the host's index of files imported into the project (core-project-samples.ts, `sas-app/projectSamples`):
  // it pins the imported blobs (the core's 24 h import lease), so an undo never drops an import
  BOOK('projectSamples', "the project's imported-sample index (bookkeeping: it keeps the imported files)"),
];

const byName = new Map(CORE_DATA_UNDO_LEDGER.map((e) => [e.name, e]));
const loggedUnknown = new Set<string>();

/** The ledger entry for a key name (exact, or the longest entry the name ends in as `:<entry>`), or null. */
export function ledgerEntryFor(name: string): UndoLedgerEntry | null {
  const exact = byName.get(name);
  if (exact) return exact;
  let best: UndoLedgerEntry | null = null;
  for (const e of CORE_DATA_UNDO_LEDGER) {
    if (name.endsWith(`:${e.name}`) && (!best || e.name.length > best.name.length)) best = e;
  }
  return best;
}

/** The undo class of a panel's key (`name` as the panel passes it). Unknown keys are undoable and logged once. */
export function undoClassForPanelKey(pluginId: string, name: string): boolean {
  const e = ledgerEntryFor(name);
  if (e) return e.undo;
  const tag = `${pluginId}\u0000${name.replace(/^track:[0-9a-fA-F-]{36}:/, 'track:<id>:')}`;
  if (!loggedUnknown.has(tag)) {
    loggedUnknown.add(tag);
    console.warn(`[CoreData] ${pluginId}: '${name}' is not in the undo ledger (core-data-undo-ledger.ts); stored as undoable`);
  }
  return true;
}

/** The undo class of a stored core key (`<pluginId>/<name>`). */
export function undoClassFor(key: string): boolean {
  const at = key.lastIndexOf('/');
  return at <= 0 ? true : undoClassForPanelKey(key.slice(0, at), key.slice(at + 1));
}
