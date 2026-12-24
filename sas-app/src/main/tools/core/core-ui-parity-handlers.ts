import type { CoreOperationGuard } from '../../services/core-operation-guard';
/**
 * S-573 (Steve, D-475: "The end goal is EVERY UI feature should be able to be controlled via an API ... if you find
 * something you want to test and isn't exposed via an API please add it on demand"): the next UI actions that had no
 * API on a project of the engine core, each through the SAME path its button takes:
 *   - the contract prompt's submit: `scene_generate_contract` runs contract-prompt:generate's generation (the scene's
 *     own meter and its sibling scenes read from the DOCUMENT, never the music DB) and then the renderer's apply
 *     sequence (LoopWorkstation.handleContractPromptSubmit: the prompt's bars and meter, the BPM lock, the tempo, the
 *     key and chords, the genre, the extraction audit) as ONE intent batch: one undo step, all or nothing;
 *   - a panel's "add track" button: `panel_create_track` runs the panel's own host method (createTrack: the track,
 *     owned by the panel, with its instrument) through the plugin host's invoke chain, in the active scene only;
 *   - the drum panel's kit picker: `dsl_set_drum_kit` runs the OWNING panel's setTrackDrumKit (and its drum-fill
 *     sound-follow), as the legacy tool runs applyDrumKit;
 *   - `scene_add_track`: one `track.move` into the scene (the track keeps its clip and chain; a bussed track leaves
 *     its bus, as the legacy engine's addTrackToScene moves it out);
 *   - the bus strip: `dsl_bus_volume` (the fader, M and S), `dsl_bus_sidechain` (Duck), `dsl_bus_motion` (Motion) run
 *     the panel's bus host methods on the active scene, which the core now serves (core-plugin-hosting.ts (6)).
 * The legacy tools are unchanged; these run only on a core project (the registry's core route). No handler here
 * reads or writes the music DB or calls the legacy engine (D-452).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { PanelBusState, PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import type { SiblingSceneContext } from '../../../music-engine/services/contract-description-extractor';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreScene, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { coreTrackOwner } from '../../services/core-host-methods';
import { chordIntents, coreChordsFromLegacy, legacyFromCore } from '../../services/core-chords';
import { metaPatchIntent, metaPatchIsNoop } from '../../services/core-meta';
import { stepCore, submitCoreIntents } from '../../services/core-write-context';
import type { CoreIntent, CoreWriteFailure } from '../../services/core-intents';
import { coreFailureResult } from '../lib/core-tool-result';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';
import { coreContractFillMode } from './core-app-data-handlers';
import { resolvePanel, runBusMotion, runBusSidechain } from '../bus-tools';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange } from '../../../shared/constants/tempo-range';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;


function fail(action: string, message: string, error: string, fix: string, retryable = false): OperationResult {
  return { success: false, action, message, error, remediation: mkRemediation('validation_failed', { reason: message, fix, retryable }) };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function docOrFail(action: string): { doc: CoreDocument } | { fail: OperationResult } {
  const a = activeCoreDocument();
  if (!a) return { fail: { success: false, action, message: 'The project document is not loaded yet.', error: 'not_loaded', remediation: mkRemediation('engine_unreachable', { retryable: true }) } };
  return { doc: a.doc };
}

/** The active loop-a scene (the panels' active scene), else the first one. */
function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/** core-api-gap-handlers.ts `invokeHost`: `sceneId` is the PANEL'S ACTIVE SCENE (undefined: left as it is). */
async function invokeHost<T>(pluginId: string, method: string, args: unknown[], sceneId: string | undefined): Promise<T> {
  const { invokePluginHostMethod } = await import('../../ipc-plugin-host');
  return (await invokePluginHostMethod(pluginId, method, args, sceneId)) as T;
}

function meterText(s: { meter: { num: number; den: number } }): string {
  return `${s.meter.num}/${s.meter.den}`;
}

function parseMeter(ts: string): { num: number; den: number } | null {
  const m = /^(\d+)\/(\d+)$/.exec(ts.trim());
  return m ? { num: Number(m[1]), den: Number(m[2]) } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// The contract prompt's submit
// ---------------------------------------------------------------------------------------------------------------

/**
 * The other scenes' musical context for the contract LLM (sibling-scene-context.ts `gatherSiblingScenes`, read from
 * the document): every scene but `excludeSceneId` that has a key, with its genre and its collapsed progression.
 */
export async function coreSiblingScenes(doc: CoreDocument, excludeSceneId: string): Promise<SiblingSceneContext[]> {
  const { collapseChordProgression } = await import('../../services/sibling-scene-context');
  const out: SiblingSceneContext[] = [];
  for (const { scene } of coreScenes(doc.project)) {
    if (scene.id === excludeSceneId || !scene.key) continue;
    const genre = scene.meta['app.genre'];
    const legacy = legacyFromCore(scene);
    out.push({
      name: scene.name,
      key: scene.key.tonic,
      mode: scene.key.mode,
      genre: typeof genre === 'string' ? genre : null,
      ...(legacy && legacy.chords.length > 0 ? { chords: collapseChordProgression(legacy.chords) } : {}),
    });
  }
  return out;
}

/** The generation's chords ("Root:quality", one per slot) as the renderer's service stores them. */
function structuredChords(chords: readonly string[]): Array<{ root: string; quality: string; position: number }> {
  const out: Array<{ root: string; quality: string; position: number }> = [];
  chords.forEach((c, position) => {
    const [root, quality] = c.split(':');
    if (root) out.push({ root, quality: quality ?? 'maj', position });
  });
  return out;
}

const sceneGenerateContract: Handler = async (params) => {
  const action = 'scene_generate_contract';
  const prompt = str(params.prompt);
  if (!prompt) return fail(action, "scene_generate_contract requires a non-empty 'prompt'", 'missing_prompt', 'Pass prompt="funky breaks" (what the contract panel takes).');
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  let sceneId: string;
  if (params.sceneId !== undefined && params.sceneId !== null && params.sceneId !== '') {
    const s = await findSceneBySelector(String(params.sceneId), action);
    if (!s.ok) return s.errorResult;
    sceneId = s.sceneId;
  } else {
    const a = activeScene(d.doc);
    if (!a) return fail(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).');
    sceneId = a.id;
  }
  return generateAndApplyCoreContract(sceneId, prompt);
}

/** Explicit scene contract body. Optional controls apply only to guarded composites. */
export async function generateAndApplyCoreContract(sceneId: string, prompt: string, options: { check?: CoreOperationGuard; requestedBpm?: number } = {}): Promise<OperationResult> {
  const action = 'scene_generate_contract';
  options.check?.();
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const scene = findCoreScene(d.doc.project, sceneId)?.scene;
  if (!scene) return { success: false, action, message: `Scene not found: ${sceneId}`, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') };
  // The panel's rule: under tracks only what the scene lacks is written, and a whole contract is locked.
  const mode = coreContractFillMode(scene);
  if (mode === 'locked') {
    return fail(action, `Contract Locked: scene '${scene.name}' has a contract and ${scene.tracks.length} track(s); delete all tracks in this scene to change the contract`, 'contract_locked', 'Use a scene with no tracks, or delete its tracks first.');
  }

  // contract-prompt:generate (barsAuthority / meterAuthority 'prompt', the renderer's call), the scene's meter and the
  // sibling scenes from the document.
  const { generateContractFromPrompt } = await import('../../../music-engine/services/contract-prompt-service');
  options.check?.();
  const siblings = await coreSiblingScenes(d.doc, scene.id);
  options.check?.();
  let gen: Awaited<ReturnType<typeof generateContractFromPrompt>>;
  try {
    gen = await generateContractFromPrompt(prompt, scene.lengthBars, siblings.length > 0 ? siblings : undefined, {
      barsAuthority: 'prompt',
      meterAuthority: 'prompt',
      timeSignature: meterText(scene),
    });
  } catch (err: unknown) {
    options.check?.();
    return fail(action, `Contract generation failed: ${errText(err)}`, 'generation_failed', 'Retry; check the network and sign-in.', true);
  }
  options.check?.();
  if (gen.refused) {
    return fail(action, `Contract generation failed: ${gen.error ?? 'the AI service refused'}`, 'generation_failed', gen.refused === 'SIGNED_OUT'
      ? 'Ask the user to sign in (Settings → Account), then retry.' : 'Retry when the quota starts again, or set the key and chords yourself (set_musical_context).', false);
  }
  if ((!gen.success && !gen.usedDefaults) || !gen.parameters || !gen.chords) {
    return fail(action, `Contract generation failed: ${gen.error ?? 'no contract came back'}`, 'generation_failed', 'Retry, or set the key and chords yourself (set_musical_context).', true);
  }
  const parameters = gen.parameters;

  // The apply, read from the document as it is NOW (the generation took seconds), sent with its baseSeq: an edit that
  // landed meanwhile refuses the batch (SEQ_CONFLICT) rather than being merged.
  const now = docOrFail(action);
  if ('fail' in now) return now.fail;
  const cur = findCoreScene(now.doc.project, scene.id)?.scene;
  if (!cur) return { success: false, action, message: `Scene '${scene.name}' was removed while the contract was generated; nothing was written.`, error: 'scene_not_found', remediation: mkRemediation('scene_not_found') };
  if (coreContractFillMode(cur) !== mode) {
    return fail(action, `Contract Locked: the tracks, chords or genre of scene '${cur.name}' changed while the contract was generated; nothing was written`, 'contract_locked', 'Look at the scene again, then retry if it still lacks a contract.');
  }
  const bars = gen.effectiveBars ?? cur.lengthBars;
  const meter = parseMeter(gen.effectiveTimeSignature ?? meterText(cur)) ?? cur.meter;
  const lengthChanged = bars !== cur.lengthBars;
  const meterChanged = meter.num !== cur.meter.num || meter.den !== cur.meter.den;
  if (mode !== 'free' && (lengthChanged || meterChanged)) {
    return fail(action, `Contract Locked: the description asks for ${bars} bars in ${meter.num}/${meter.den}; the tracks of scene '${cur.name}' keep it at ${cur.lengthBars} bars in ${meterText(cur)}. Nothing was changed.`, 'contract_locked', 'Leave the bars and meter out of the prompt, or change the length first (scene_set_bars).');
  }
  const intents: CoreIntent[] = [];
  // bars, then the meter, BEFORE the chords (the core clears a scene's chords on either change, as scene:setBars and
  // scene:setTimeSignature clear the legacy progression row)
  if (lengthChanged) intents.push({ command: 'scene.setLength', params: { sceneId: cur.id, bars } });
  if (meterChanged) intents.push({ command: 'scene.setMeter', params: { sceneId: cur.id, num: meter.num, den: meter.den } });

  // The BPM lock (deck:getBpmLockStatus: 2+ scenes or a transition): locked keeps the project's tempo.
  const { coreBpmLockStatus } = await import('../../services/core-scene-ipc');
  options.check?.();
  const lock = coreBpmLockStatus(now.doc);
  // The raw bpm, as the renderer's handleTempoChange sends it (deck:setGlobalBPM, no rounding)
  const suggested = options.requestedBpm ?? parameters.bpm;
  let tempoNote: string;
  let tempo = now.doc.project.tempo;
  if (mode !== 'free') {
    tempoNote = `tempo kept at ${tempo} BPM (the scene has tracks; the contract suggested ${suggested})`;
  } else if (lock?.isLocked) {
    tempoNote = `BPM locked at ${tempo} (the project has ${lock.sceneCount} scenes${lock.transitionCount > 0 ? ' and transitions' : ''}; the contract suggested ${suggested})`;
  } else if (suggested === tempo) {
    tempoNote = `tempo ${tempo} BPM (unchanged)`;
  } else if (!isTempoInRange(suggested)) {
    tempoNote = `tempo kept at ${tempo} BPM (the suggested ${suggested} is outside ${TEMPO_MIN_BPM}–${TEMPO_MAX_BPM})`;
  } else {
    intents.push({ command: 'project.setTempo', params: { bpm: suggested } });
    tempoNote = `tempo ${tempo} → ${suggested} BPM`;
    tempo = suggested;
  }

  // The key and the chords (LoopProjectService.updateChordProgression → save-scene-chord-progression), on the grid of
  // the scene's length and meter after the batch's own changes.
  const conv = coreChordsFromLegacy(
    { key: { tonic: parameters.key.tonic, mode: parameters.key.mode }, chords: structuredChords(gen.chords), locked: false, seed: cur.chords.seed },
    { lengthBars: bars, meter }
  );
  if (!conv.ok) return fail(action, `The generated chords do not fit the scene: ${conv.error} (${conv.pointer})`, 'generation_failed', 'Retry the generation.', true);
  const base = lengthChanged || meterChanged ? { chords: { ...cur.chords, segments: [] }, key: cur.key } : { chords: cur.chords, key: cur.key };
  // Chords the tracks may follow stay, and so does their key.
  const keepChords = mode === 'genreOnly';
  if (!keepChords) intents.push(...chordIntents(cur.id, base, { chords: conv.chords, key: conv.key }));

  // The genre (only when the extraction named one, as the renderer saves it) and the extraction audit, one meta patch.
  const set: Record<string, unknown> = {};
  if (parameters.genre !== undefined && parameters.genre !== null) set['app.genre'] = parameters.genre === '' ? null : parameters.genre;
  if (parameters.extracted) set['app.extracted'] = parameters.extracted;
  if (Object.keys(set).length > 0) {
    const m = metaPatchIntent({ kind: 'scene', id: cur.id }, set);
    if (!m.ok) return fail(action, `The contract's genre or audit cannot be stored: ${m.error} (${m.pointer})`, 'invalid_contract', 'Retry the generation.');
    if (!metaPatchIsNoop(cur.meta, m.patch)) intents.push(m.intent);
  }

  let seq: number | undefined;
  let openEpoch = now.doc.openEpoch ?? undefined;
  if (intents.length > 0) {
    options.check?.();
    const r = await submitCoreIntents(intents, { baseSeq: now.doc.seq, baseEpoch: now.doc.openEpoch });
    options.check?.();
    if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure, 'scene');
    seq = r.data.seq;
    openEpoch = r.data.openEpoch ?? openEpoch;
  }
  // The description itself, stored on the scene in the undo step of the batch (both carry the call's own group), as
  // the page stores it: a scene an agent described and one described in the page are the same scene afterwards. A
  // composite (`options.check`) stores it itself. Whole or not at all, as on the page: a refused store takes the
  // batch back.
  if (!options.check) {
    const { writeCoreSceneContract } = await import('../../services/core-scene-contract-service');
    const stored = await writeCoreSceneContract(cur.id, prompt);
    if (!stored.success) {
      // Only what was just written: an edit by someone else in between is not undone in its place.
      const back = seq !== undefined ? await stepCore(true, openEpoch === undefined ? undefined : { seq, openEpoch, redo: false }) : undefined;
      const left = back && !back.ok
        ? ` The rest of the contract could not be taken back (${back.error}): undo once to remove it.`
        : ' Nothing was written.';
      return fail(action, `The description could not be stored on scene '${cur.name}': ${stored.error ?? 'the store gave no reason'}.${left}`, 'contract_prompt_not_stored', 'Retry; a description is at most 1 MiB of text.', true);
    }
  }
  options.check?.();

  const key = keepChords ? cur.key : conv.key;
  const keyText = key ? `${key.tonic} ${key.mode}` : 'no key';
  const chordText = keepChords ? 'its own key and chords kept' : `${gen.chords.length} chord slot(s)`;
  const events: DomainEvent[] = [];
  if (lengthChanged) events.push(makeDomainEvent('scene:bars-changed', { sceneId: cur.id, bars }));
  if (meterChanged) events.push(makeDomainEvent('scene:time-signature-changed', { sceneId: cur.id, timeSignature: `${meter.num}/${meter.den}` }));
  if (tempo !== now.doc.project.tempo) events.push(makeDomainEvent('bpm:changed', { bpm: tempo }));
  events.push(makeDomainEvent('scene:musical-context-changed', { sceneId: cur.id, ...(key ? { key: `${key.tonic} ${key.mode}` } : {}), ...(typeof set['app.genre'] === 'string' ? { genre: set['app.genre'] } : {}) }));
  return {
    success: true,
    action,
    message: `Contract for '${cur.name}': ${keyText}, ${chordText}, ${bars} bars of ${meter.num}/${meter.den}, ${tempoNote}${gen.usedDefaults ? ' (the prompt could not be read: random defaults were used)' : ''}`,
    changes: {
      sceneId: cur.id,
      sceneName: cur.name,
      prompt,
      ...(options.requestedBpm !== undefined ? { requestedBpm: options.requestedBpm, llmSuggestedBpm: parameters.bpm } : {}),
      usedDefaults: gen.usedDefaults === true,
      key: key?.tonic ?? null,
      mode: key?.mode ?? null,
      chords: keepChords ? null : gen.chords,
      ...(keepChords ? { chordsKept: true } : {}),
      bars,
      timeSignature: `${meter.num}/${meter.den}`,
      bpm: tempo,
      suggestedBpm: suggested,
      bpmLocked: lock?.isLocked === true,
      genre: parameters.genre ?? null,
      ...(!keepChords && conv.dropped.length > 0 ? { dropped: conv.dropped } : {}),
      ...(seq !== undefined ? { coreSeq: seq } : {}),
    },
    events,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// A panel's "add track"
// ---------------------------------------------------------------------------------------------------------------

const panelCreateTrack: Handler = async (params) => {
  const action = 'panel_create_track';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const p = resolvePanel(params.panel, action);
  if (!p.ok) return p.errorResult;
  const scene = activeScene(d.doc);
  if (!scene) return fail(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).');
  // A panel makes its tracks in ITS active scene (createTrack); another scene would repoint every panel to it.
  if (params.sceneId !== undefined && params.sceneId !== null && params.sceneId !== '') {
    const s = await findSceneBySelector(String(params.sceneId), action);
    if (!s.ok) return s.errorResult;
    if (s.sceneId !== scene.id) {
      return fail(action, `A panel makes tracks in the active scene ('${scene.name}'), not in '${s.displayName ?? s.sceneName}'`, 'scene_not_active', 'Omit sceneId, or make that scene the active one first.');
    }
  }
  const options: Record<string, unknown> = {};
  const name = str(params.name);
  if (name) options.name = name;
  const role = str(params.role);
  if (role) options.role = role;
  if (params.loadSynth !== undefined) {
    if (typeof params.loadSynth !== 'boolean') return fail(action, 'loadSynth must be true or false', 'bad_load_synth', 'Pass loadSynth=true to load an instrument.');
    options.loadSynth = params.loadSynth;
  }
  const synthName = str(params.synthName);
  if (synthName) options.synthName = synthName;
  const instrumentPluginId = str(params.instrumentPluginId);
  if (instrumentPluginId) options.instrumentPluginId = instrumentPluginId;
  if (params.trackIndex !== undefined) {
    if (typeof params.trackIndex !== 'number' || !Number.isInteger(params.trackIndex) || params.trackIndex < 0) return fail(action, 'trackIndex must be a 0-based integer', 'bad_index', 'Omit trackIndex for the end of the scene.');
    options.trackIndex = params.trackIndex;
  }
  let handle: PluginTrackHandle;
  try {
    handle = await invokeHost<PluginTrackHandle>(p.pluginId, 'createTrack', [options], scene.id);
  } catch (err: unknown) {
    return fail(action, `The ${p.panel} panel could not make the track: ${errText(err)}`, 'create_failed', 'Read the message (a full panel, a plugin the scan does not list, ...).');
  }
  const now = activeCoreDocument()?.doc;
  const place = now ? findCoreTrack(now.project, handle.id) : null;
  return {
    success: true,
    action,
    message: `The ${p.panel} panel made '${handle.name}' in '${scene.name}'${handle.instrumentName ? ` with ${handle.instrumentName}` : ''}`,
    changes: {
      trackId: handle.id,
      name: handle.name,
      panel: p.panel,
      pluginId: p.pluginId,
      sceneId: scene.id,
      role: handle.role ?? null,
      instrumentPluginId: handle.instrumentPluginId ?? null,
      instrumentName: handle.instrumentName ?? null,
      chain: place ? place.track.chain.map((s) => s.type) : [],
    },
    events: [makeDomainEvent('track:created', { sceneId: scene.id, trackId: handle.id, displayName: handle.name, kind: 'synth', ...(handle.role ? { role: handle.role } : {}) })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// The drum panel's kit picker
// ---------------------------------------------------------------------------------------------------------------

/** drum-kit-tools.ts: the single-sound sampler takes these. */
const SAMPLE_EXTENSIONS = /\.(wav|aiff?|flac)$/iu;

function looksLikePath(sample: string): boolean {
  return sample.startsWith('/') || sample.startsWith('~') || sample.startsWith('./') || /^[A-Za-z]:[\\/]/u.test(sample);
}

const setDrumKit: Handler = async (params) => {
  const action = 'dsl_set_drum_kit';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const sel = str(params.track);
  if (!sel) return fail(action, 'a track selector is required', 'missing_track', 'Pass track="<name or id>".');
  const sample = str(params.sample);
  if (!sample) return fail(action, 'a sample is required', 'missing_sample', 'Pass sample="808 kick" or an absolute .wav path.');
  const found = await findTrackBySelector(sel, action);
  if (!found.ok) return found.errorResult;
  const place = findCoreTrack(d.doc.project, found.trackId);
  if (!place) return { success: false, action, message: `Track not found: ${sel}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') };
  const owner = coreTrackOwner(place.track);
  if (!owner) {
    return fail(action, `'${place.track.name}' belongs to no panel, so it has no kit picker on these projects`, 'track_not_owned', 'Use a track a panel made (the drum panel).');
  }

  let samplePath: string;
  if (looksLikePath(sample)) {
    const os = await import('os');
    const path = await import('path');
    const fs = await import('fs');
    const expanded = sample === '~' ? os.homedir() : sample.startsWith('~/') ? path.join(os.homedir(), sample.slice(2)) : sample;
    if (!SAMPLE_EXTENSIONS.test(expanded)) {
      return { success: false, action, message: 'Unsupported sample file type', error: 'Unsupported file extension', remediation: mkRemediation('unsupported_value', { reason: `'${sample}' is not a supported audio file: the drum sampler takes .wav, .aif/.aiff or .flac.`, retryable: false }) };
    }
    if (!fs.existsSync(expanded)) {
      return { success: false, action, message: `Sample file not found: ${expanded}`, error: 'Sample path does not exist', remediation: mkRemediation('fs_path_invalid', { reason: `Sample file not found at '${expanded}'.`, retryable: false }) };
    }
    samplePath = expanded;
  } else {
    // The sample library is the machine's index (never a project table).
    const { findSampleBySelector } = await import('../lib/prerequisites');
    const s = await findSampleBySelector(sample, action);
    if (!s.ok) return s.errorResult;
    const { getSampleLibraryService } = await import('../../services/sample-library-service');
    const row = getSampleLibraryService().getSampleById(s.sampleId);
    if (!row?.filePath) return { success: false, action, message: `Sample file path unavailable for '${s.sampleFilename}'`, error: 'Sample record has no file path', remediation: mkRemediation('sample_not_found', { retryable: false }) };
    samplePath = row.filePath;
  }

  // The owning panel's own kit picker (scene undefined: a background scene's track never moves the panels' scene).
  try {
    await invokeHost<void>(owner, 'setTrackDrumKit', [place.track.id, { samplePath }], undefined);
  } catch (err: unknown) {
    return { success: false, action, message: 'Failed to set drum kit', error: errText(err), remediation: mkRemediation('engine_unreachable', { reason: `Failed to set the drum sample on "${place.track.name}": ${errText(err)}` }) };
  }

  // Drum-fill sound-follow (the legacy tool's): the fill tracks borrowing this track's sound take the new sample too.
  // Per-member failures never undo the primary swap (non-fatal, as on the legacy path).
  const followed: string[] = [];
  try {
    const { parseFills, dependentsOfSource } = await import('@signalsandsorcery/drum-generator');
    const data = await invokeHost<Record<string, unknown>>(owner, 'getAllSceneData', [place.scene.id], undefined);
    for (const member of dependentsOfSource(parseFills(data ?? {}), place.track.id)) {
      const dep = findCoreTrack(activeCoreDocument()?.doc.project ?? d.doc.project, member.dbId);
      if (!dep || coreTrackOwner(dep.track) !== owner) continue;
      try {
        await invokeHost<void>(owner, 'setTrackDrumKit', [dep.track.id, { samplePath }], undefined);
        followed.push(dep.track.id);
      } catch (err: unknown) {
        console.warn(`[dsl_set_drum_kit] fill follow failed for ${dep.track.id} (non-fatal): ${errText(err)}`);
      }
    }
  } catch (err: unknown) {
    console.warn(`[dsl_set_drum_kit] fill follow scan failed (non-fatal): ${errText(err)}`);
  }

  const sampleName = samplePath.split(/[\\/]/).pop() ?? samplePath;
  return {
    success: true,
    action,
    message: `Set "${sampleName}" as the drum sample on "${place.track.name}"`,
    changes: { track: place.track.name, trackId: place.track.id, sampleName, samplePath, ...(followed.length > 0 ? { followedFills: followed } : {}) },
    events: [makeDomainEvent('track:instrument-changed', { trackId: place.track.id, instrumentName: sampleName })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// scene_add_track
// ---------------------------------------------------------------------------------------------------------------

const sceneAddTrack: Handler = async (params) => {
  const action = 'scene_add_track';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const sceneSel = str(params.sceneId);
  const trackSel = str(params.trackId);
  if (!sceneSel || !trackSel) return fail(action, 'sceneId and trackId are required', 'missing_params', 'Pass sceneId="<scene>" trackId="<track>".');
  const s = await findSceneBySelector(sceneSel, action);
  if (!s.ok) return s.errorResult;
  const t = await findTrackBySelector(trackSel, action);
  if (!t.ok) return t.errorResult;
  const place = findCoreTrack(d.doc.project, t.trackId);
  const dest = findCoreScene(d.doc.project, s.sceneId)?.scene;
  if (!place || !dest) return { success: false, action, message: 'The track or the scene is not in the project', error: 'not_found', remediation: mkRemediation('track_not_found') };
  const base = { trackId: place.track.id, trackName: place.track.name, sceneId: dest.id, sceneName: dest.name };
  if (place.scene.id === dest.id) {
    return { success: true, action, message: `'${place.track.name}' is already in scene '${dest.name}' (left in place)`, changes: { ...base, alreadyInScene: true } };
  }
  // One move: the track keeps its clip and chain, lands at the end of the scene, on no bus (a bus is its scene's).
  const r = await submitCoreIntents(
    [{ command: 'track.move', params: { trackId: place.track.id, sceneId: dest.id, index: dest.tracks.length, busId: null } }],
    { baseSeq: d.doc.seq, baseEpoch: d.doc.openEpoch }
  );
  if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure, 'track');
  return {
    success: true,
    action,
    message: `Added '${place.track.name}' to scene '${dest.name}' (moved from '${place.scene.name}')`,
    // No `track:scene-changed` event, as the legacy scene_add_track sends none: the renderer answers that event from an
    // agent by selecting the destination scene on the left deck (trial s573-r1), a scene-context side effect.
    changes: { ...base, fromSceneId: place.scene.id, coreSeq: r.data.seq },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// The bus strip: fader, M, S, Duck, Motion (the active scene)
// ---------------------------------------------------------------------------------------------------------------

async function busTarget(action: string, rawPanel: unknown): Promise<{ ok: true; panel: string; pluginId: string; sceneId: string } | { ok: false; fail: OperationResult }> {
  const d = docOrFail(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const p = resolvePanel(rawPanel, action);
  if (!p.ok) return { ok: false, fail: p.errorResult };
  const scene = activeScene(d.doc);
  if (!scene) return { ok: false, fail: fail(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).') };
  return { ok: true, panel: p.panel, pluginId: p.pluginId, sceneId: scene.id };
}

function busChanges(panel: string, sceneId: string, s: PanelBusState): Record<string, unknown> {
  return { panel, sceneId, engaged: s.engaged, volumeDb: s.volume, muted: s.muted, soloed: s.soloed, fx: s.fx };
}

/**
 * `dsl_bus_volume`: the strip's fader, M and S, in that order (the legacy tool's), as ONE undo step (the call's D26
 * group). A later field that fails puts the earlier ones back (and takes out a bus this call engaged), so the call
 * lands whole or not at all.
 */
const busVolume: Handler = async (params) => {
  const action = 'dsl_bus_volume';
  const c = await busTarget(action, params.panel);
  if (!c.ok) return c.fail;
  const steps: Array<{ method: string; value: number | boolean; key: 'volume' | 'muted' | 'soloed' }> = [];
  if (typeof params.volumeDb === 'number' && Number.isFinite(params.volumeDb)) steps.push({ method: 'setPanelBusVolume', value: params.volumeDb, key: 'volume' });
  if (typeof params.muted === 'boolean') steps.push({ method: 'setPanelBusMute', value: params.muted, key: 'muted' });
  if (typeof params.soloed === 'boolean') steps.push({ method: 'setPanelBusSolo', value: params.soloed, key: 'soloed' });
  if (steps.length === 0) {
    return { success: false, action, message: 'Nothing to set — provide at least one of volumeDb, muted, soloed.', error: 'missing_fields', remediation: mkRemediation('unsupported_value', { retryable: false }) };
  }
  let before: PanelBusState;
  try {
    before = await invokeHost<PanelBusState>(c.pluginId, 'getPanelBusState', [c.sceneId], c.sceneId);
  } catch (err: unknown) {
    return fail(action, `Panel bus read failed: ${errText(err)}`, 'bus_read_failed', 'Retry once the project has loaded.', true);
  }
  const done: typeof steps = [];
  for (const step of steps) {
    try {
      await invokeHost<void>(c.pluginId, step.method, [c.sceneId, step.value], c.sceneId);
      done.push(step);
    } catch (err: unknown) {
      const undone = await putBusBack(c.pluginId, c.sceneId, before, done);
      return fail(action, `Panel bus ${step.key} failed: ${errText(err)}${done.length > 0 ? `; ${undone}` : ''}`, 'bus_op_failed', 'Read the message; dsl_bus_inspect shows the bus.');
    }
  }
  const after = await invokeHost<PanelBusState>(c.pluginId, 'getPanelBusState', [c.sceneId], c.sceneId);
  return {
    success: true,
    action,
    message: `${c.panel} bus updated: ${after.volume.toFixed(1)} dB${after.muted ? ', muted' : ''}${after.soloed ? ', soloed' : ''}.`,
    changes: busChanges(c.panel, c.sceneId, after),
    events: [makeDomainEvent('bus:updated', { panel: c.panel, sceneId: c.sceneId, op: 'mixer' })],
  };
};

/** The cleanup of a partly applied dsl_bus_volume: the applied fields back to their values, a new bus taken out. */
async function putBusBack(pluginId: string, sceneId: string, before: PanelBusState, done: ReadonlyArray<{ method: string; key: 'volume' | 'muted' | 'soloed' }>): Promise<string> {
  try {
    if (!before.engaged) {
      await invokeHost<void>(pluginId, 'disengagePanelBus', [sceneId], sceneId);
      return 'the bus this call engaged was taken out again';
    }
    for (const step of [...done].reverse()) await invokeHost<void>(pluginId, step.method, [sceneId, before[step.key]], sceneId);
    return 'the fields already set were put back';
  } catch (err: unknown) {
    console.error(`[dsl_bus_volume] putting the bus back failed: ${errText(err)}`);
    return `putting the bus back failed too (${errText(err)}): user_undo reverts the whole call`;
  }
}

const busSidechain: Handler = async (params) => {
  const action = 'dsl_bus_sidechain';
  const c = await busTarget(action, params.panel);
  if (!c.ok) return c.fail;
  return runBusSidechain(action, params, { panel: c.panel, pluginId: c.pluginId }, c.sceneId);
};

const busMotion: Handler = async (params) => {
  const action = 'dsl_bus_motion';
  const c = await busTarget(action, params.panel);
  if (!c.ok) return c.fail;
  return runBusMotion(action, params, { panel: c.panel, pluginId: c.pluginId }, c.sceneId);
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_UI_PARITY_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  scene_generate_contract: sceneGenerateContract,
  panel_create_track: panelCreateTrack,
  dsl_set_drum_kit: setDrumKit,
  scene_add_track: sceneAddTrack,
  dsl_bus_volume: busVolume,
  dsl_bus_sidechain: busSidechain,
  dsl_bus_motion: busMotion,
};
