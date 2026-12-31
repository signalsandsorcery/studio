/** S-639 B5: headless generation on core projects. The legacy LLM validation and note processing are shared;
 * project reads and writes use the document and panel host only. Jobs retain their originating project and undo
 * group even when a dependency completes later. A switch or reopen refuses further work, including rollback.
 */
import { runInCoreGenerationGuard, currentCoreGenerationGuard, captureCoreGenerationGuard as projectCheck } from '../../services/core-generation-guard';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { GenerationRequest, Key, Mode } from '../../../shared/types/midi-types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { barsToQn, tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { coreTracks, findCoreTrack, findCoreScene, TICKS_PER_QUARTER } from '../../services/core-document';
import { coreSceneFor } from '../../services/core-musical-context';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { currentCoreWrite, runInCoreWrite } from '../../services/core-write-context';
import { runCoreRouted } from '../../services/core-routed-call';
import { startAsyncJob } from '../../services/async-job-helper';
import { generationSignal } from '../../services/generations';
import { getCurrentExecuteContext, runInExecuteContext } from '../../services/execute-context';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { coreGenerationContextForScene, DEFAULT_SYNTH } from '../../services/core-plugin-hosting';
import { JobManager } from '../../services/job-manager';
import { findTrackBySelector, findSceneBySelector } from '../lib/prerequisites';
import { coreOwnedTrack, invokeOwnerHost } from './core-panel-route';
import type { GenerationContext } from '../generation-midi-tools';
import { computeGrooveDigest, isGrooveDigestEnabled, renderGrooveDigest } from '../../services/groove-digest';
import { simulacrumPresetService } from '../../../music-engine/services/simulacrum-preset-service';
import { buildPresetCategory } from '../../../music-engine/services/note-range-analyzer';
import { toInstrumentType } from '../../../music-engine/constants/instrument-classification';
import { midiQuality } from '../../services/midi-quality-signals';
import { FILL_FAMILIES, buildFillMidi, type FillBarCount, type FillFamily, type FillDensityLevel } from '../../../music-engine/fills/fill-patterns';
import { DESCRIBE_AGAIN, FILL_AGAIN, FILL_EMPTY, NO_NOTES_LEFT, noNotes } from '../lib/no-notes';
import { decideFill } from '../../../music-engine/fills/fill-decider';

type Params = Record<string, unknown>;
type Handler = (params: Params) => Promise<OperationResult>;
type Check = () => void;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const failure = (action: string, message: string): OperationResult => ({ success: false, action, message, error: message });
function unsupported(action: string, message: string, error: string, fix: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason: message, fix });
  return { success: false, action, message, error, remediation, suggestion: remediationToSuggestion(remediation) };
}
const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err);

function documentNow(): NonNullable<ReturnType<typeof activeCoreDocument>>['doc'] {
  const doc = activeCoreDocument()?.doc;
  if (!doc) throw new Error('The project document is not loaded yet.');
  return doc;
}

async function callCore(name: string, params: Params): Promise<OperationResult> {
  const { CORE_TOOL_HANDLERS } = await import('./core-tool-handlers');
  const handler = CORE_TOOL_HANDLERS[name];
  if (!handler) throw new Error(`The core handler for ${name} is unavailable.`);
  return handler(params);
}

function job(name: string, params: Params, work: (check: Check) => Promise<OperationResult>, check: Check = currentCoreGenerationGuard() ?? projectCheck()): OperationResult {
  check();
  const ctx = currentCoreWrite();
  const executeCtx = getCurrentExecuteContext();
  if (!ctx || !executeCtx) return failure(name, 'Generation requires the tool registry write context.');
  /** Also between its steps a cancelled job goes no further. */
  const alive: Check = () => { check(); generationSignal()?.throwIfAborted(); };
  const deps = Array.isArray(params.dependsOn) && params.dependsOn.every((v): v is string => typeof v === 'string') ? params.dependsOn : undefined;
  return startAsyncJob({
    toolName: name, metadata: { projectId: getCurrentCoreProject()?.id, track: params.track },
    etaSeconds: { min: 5, max: name === 'generate_scene_midi_bulk' ? 300 : 45 },
    blockingDownstream: ['play_scene'], resultLabel: name,
    ...(deps ? { dependsOn: deps } : {}),
  }, async () => runInCoreGenerationGuard(alive, () => runInExecuteContext(executeCtx, () => runInCoreWrite(ctx, () => runCoreRouted(name, async () => {
    alive();
    const result = await work(alive);
    return result.success ? { ok: true, data: result } : { ok: false, error: result.error ?? result.message, remediation: result.remediation, ...(result.errorDetails && { data: result }) };
  })))));
}

async function target(params: Params, action: string): Promise<OperationResult | { id: string; name: string; index: number }> {
  const tracks = coreTracks(documentNow().project);
  const selector = params.trackGuid ?? params.track ?? params.trackId;
  const numeric = typeof selector === 'number' || (typeof selector === 'string' && /^-?\d+$/.test(selector));
  const byIndex = numeric ? tracks[Number(selector)]?.track : undefined;
  const gate = await findTrackBySelector(byIndex?.id ?? String(selector ?? ''), action);
  if (!gate.ok) return gate.errorResult;
  return { id: gate.trackId, name: gate.trackName, index: tracks.findIndex((t) => t.track.id === gate.trackId) };
}

async function notesFor(trackId: string): Promise<Array<{ startBeat: number; durationBeats: number; pitch: number; velocity: number }>> {
  const place = findCoreTrack(documentNow().project, trackId);
  const store = peekCoreDocumentStore();
  if (!place || !store) throw new Error(`Track ${trackId} is no longer available.`);
  const read = await store.getClips([place.track.clipId]);
  if (!read.ok) throw new Error(read.error ?? 'Failed to read MIDI.');
  return (read.data[0]?.notes ?? []).map((n) => ({ startBeat: n.start / TICKS_PER_QUARTER, durationBeats: n.dur / TICKS_PER_QUARTER, pitch: n.pitch, velocity: n.vel }));
}

async function applyPreset(
  trackId: string,
  preset: { id?: string; state: string; stateBase64?: string; name: string; badgeName?: string; category?: string },
  check: Check,
): Promise<void> {
  check();
  const owned = coreOwnedTrack('generate_midi', trackId);
  if (!owned.ok) throw new Error(owned.fail.message);
  const { coreTrackInstrumentKind } = await import('../../services/core-plugin-hosting');
  const inst = await coreTrackInstrumentKind(trackId);
  check();
  if (inst.kind === 'other') throw new Error(`${DEFAULT_SYNTH} presets cannot replace '${inst.name}'; use skipPresetSelection to keep its sound.`);
  if (inst.kind === 'none') await invokeOwnerHost(owned.owner, 'loadSynthPlugin', [trackId, DEFAULT_SYNTH]);
  check();
  const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
  invalidateParamCache(trackId);
  await invokeOwnerHost(owned.owner, 'setRawPluginState', [trackId, 0, preset.stateBase64 ?? preset.state]);
  check();
  const sceneId = findCoreTrack(documentNow().project, trackId)?.scene.id;
  if (sceneId) {
    if (preset.id) {
      await invokeOwnerHost(owned.owner, 'setSceneData', [sceneId, `track:${trackId}:presetId`, preset.id]);
      check();
    }
    await invokeOwnerHost(owned.owner, 'setSceneData', [sceneId, `track:${trackId}:presetName`, preset.badgeName ?? preset.name]);
    check();
    await invokeOwnerHost(owned.owner, 'setSceneData', [sceneId, `track:${trackId}:presetCategory`, preset.category ?? null]);
  }
}

function barsOf(params: Params): number {
  const raw = params.bars ?? params.length_bars ?? (typeof params.length === 'string' ? params.length.match(/(\d+)\s*bar/i)?.[1] : undefined) ?? 4;
  const bars = Number(raw);
  if (!Number.isInteger(bars) || bars < 1 || bars > 32) throw new Error('bars must be an integer from 1 to 32.');
  return bars;
}

function positionOf(params: Params): number {
  const raw = params.start_bar ?? params.start_position ?? params.starting_at ?? params.at ?? params.from_bar ?? params.begin_at ?? params.position;
  if (raw === undefined) return 0;
  const bar = typeof raw === 'number' ? raw : Number(String(raw).match(/(\d+)/)?.[1] ?? 1);
  return Math.max(0, bar - 1);
}

const KEYS: readonly string[] = ['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B'];
const MODES: readonly string[] = ['major', 'minor', 'dorian', 'phrygian', 'lydian', 'mixolydian', 'aeolian', 'locrian', 'harmonic_minor', 'melodic_minor', 'blues', 'pentatonic_major', 'pentatonic_minor'];
function keyOf(value: unknown): Key { if (value === undefined) return 'C'; if (typeof value === 'string' && KEYS.includes(value)) return value as Key; throw new Error('Unsupported musical key.'); }
function modeOf(value: unknown): Mode { if (value === undefined) return 'major'; if (typeof value === 'string' && MODES.includes(value)) return value as Mode; throw new Error('Unsupported musical mode.'); }

export async function generateCoreMidiNow(params: Params, trackId: string, check: Check): Promise<OperationResult> {
  const { generateClipWithLLM, postProcessGeneratedMidi, selectPresetCategoryWithLLM, toPathBGenerationContext } = await import('../generation-midi-tools');
  check();
  const place = findCoreTrack(documentNow().project, trackId);
  const owned = coreOwnedTrack('generate_midi', trackId);
  if (!place || !owned.ok) return owned.ok ? failure('generate_midi', 'Track disappeared.') : owned.fail;
  const meter = text(params.timeSignature);
  const timeSignature = !meter || meter === 'from_project' ? `${place.scene.meter.num}/${place.scene.meter.den}` : meter;
  if (!tryParseTimeSignature(timeSignature)) return failure('generate_midi', `Invalid timeSignature '${timeSignature}'`);
  const bars = barsOf(params);
  const position = positionOf(params);
  const startBeat = barsToQn(position, `${place.scene.meter.num}/${place.scene.meter.den}`);
  const sceneBeats = barsToQn(place.scene.lengthBars, `${place.scene.meter.num}/${place.scene.meter.den}`);
  if (startBeat + barsToQn(bars, timeSignature) > sceneBeats) return failure('generate_midi', 'The requested MIDI extends past the scene. Choose fewer bars or an earlier position.');
  const pins: string[] = [];
  for (const selector of Array.isArray(params.referenceTracks) ? params.referenceTracks : []) {
    const gate = await findTrackBySelector(String(selector), 'generate_midi');
    if (!gate.ok) return gate.errorResult;
    if (gate.trackId === trackId) continue;
    if ((await notesFor(gate.trackId)).length === 0) return unsupported('generate_midi', `Reference track "${gate.trackName}" has no saved MIDI to write against`, 'reference_track_empty', 'Generate or write MIDI on the reference track first.');
    pins.push(gate.trackId);
  }
  check();
  let context: GenerationContext;
  if (params.generationContext && typeof params.generationContext === 'object') {
    context = params.generationContext as GenerationContext;
  } else {
    context = { ...toPathBGenerationContext(await coreGenerationContextForScene(place.scene.id, trackId, { pinTrackDbIds: pins })), timeSignature };
    check();
    if (isGrooveDigestEnabled()) {
      const siblings = [];
      for (const track of place.scene.tracks) {
        if (track.id !== trackId) siblings.push({ role: track.role, notes: await notesFor(track.id) });
      }
      const digest = computeGrooveDigest(siblings, `${place.scene.meter.num}/${place.scene.meter.den}`, place.scene.lengthBars);
      if (digest) context.grooveDigest = renderGrooveDigest(digest);
    }
  }
  check();
  const description = text(params.description) || text(params.pattern) || text(params.style) || text(params.prompt) || 'musical pattern';
  const role = text(params.role) ?? 'inferred';
  const request: GenerationRequest = {
    role, key: keyOf(params.key), mode: modeOf(params.mode), bars,
    style: description, context: `Time signature: ${timeSignature}. ${text(params.context) ?? description}`,
    timeSignature, swing: typeof params.swing === 'number' ? params.swing : 0,
    quantizeGrid: '1/16', humanize: 10,
    ...(role === 'drums' ? { register: [35, 81] as [number, number], density: typeof params.intensity === 'number' ? params.intensity : 3 } : {}),
  };
  if (typeof params.chordProgression === 'string') request.context += ` Chord progression: ${params.chordProgression}.`;
  const result = await generateClipWithLLM(request, 3, context);
  check();
  if (!result.success || !result.spec) return { ...failure('generate_midi', result.errors?.join(' ') || 'No MIDI clip was generated'), ...(result.refused && { errorDetails: { refused: result.refused } }) };
  const finalSpec = postProcessGeneratedMidi(result.spec, request);
  if (finalSpec.notes.length === 0) return noNotes('generate_midi', NO_NOTES_LEFT, DESCRIBE_AGAIN);
  let preset: { loaded: boolean; state: string | null; name: string; category: string } = { loaded: false, state: null, name: 'preset-preserved', category: 'skipped' };
  // A sampler or another plug-in is the musician's own choice of sound: only the notes are new.
  const { coreTrackInstrumentKind } = await import('../../services/core-plugin-hosting');
  const ownSound = (await coreTrackInstrumentKind(trackId)).kind === 'other';
  check();
  // The Drums panel plays one sample per track, at its own pitch on this key.
  if (owned.owner === DRUM_PANEL && place.track.chain[0]?.type === 'sampler') finalSpec.notes = finalSpec.notes.map((n) => ({ ...n, pitch: 60 }));
  if (params.skipPresetSelection !== true && !ownSound) {
    const category = buildPresetCategory(await selectPresetCategoryWithLLM(description, role));
    check();
    const selected = await simulacrumPresetService.getRandomPreset(category);
    check();
    if (!selected) return failure('generate_midi', `No presets installed for category '${category}'.`);
    await applyPreset(trackId, selected, check);
    preset = { loaded: true, state: selected.stateBase64 ?? selected.state, name: selected.badgeName ?? selected.name, category: selected.category ?? category };
  }
  check();
  const written = await callCore('midi_write_notes', { track: trackId, notes: finalSpec.notes.map((n) => ({ pitch: n.pitch, startBeat: startBeat + n.start_qn, durationBeats: n.dur_qn, velocity: n.vel, channel: n.chan ?? 0 })) });
  if (!written.success) return written; // atomic note replace: leave the old clip intact on refusal
  return {
    success: true, action: 'generate_midi', message: `Generated ${role === 'inferred' ? 'MIDI' : role} on "${place.track.name}"`,
    targets: [{ index: coreTracks(documentNow().project).findIndex((t) => t.track.id === trackId), name: place.track.name }],
    changes: { role, key: params.key, mode: params.mode, bars, notes_generated: finalSpec.notes.length, plan: result.plan, repair_attempts: result.repairAttempts,
      preset_loaded: preset.loaded, preset_category: preset.category, preset_name: preset.name, preset_state: preset.state, notes: finalSpec.notes,
      quality: midiQuality({ notes: finalSpec.notes, bars, role: toInstrumentType(role), repairAttempts: result.repairAttempts ?? 0 }) },
    events: [makeDomainEvent('track:midi-written', { trackId, noteCount: finalSpec.notes.length }), ...(preset.loaded ? [makeDomainEvent('preset:loaded', { trackId, presetName: preset.name })] : [])],
  };
}

const DRUM_PANEL = '@signalsandsorcery/drum-generator';
const active = new Map<string, number>();
export function _resetCoreGenerationsForTests(): void { active.clear(); }
const midiHandler = (drums: boolean): Handler => async (params) => {
  const name = drums ? 'dsl_generate_drums' : 'dsl_generate_midi';
  try {
    const check = currentCoreGenerationGuard() ?? projectCheck();
    check();
    const t = await target(params, name);
    check();
    if ('success' in t) return t;
    const meter = text(params.timeSignature);
    if (meter && meter !== 'from_project' && !tryParseTimeSignature(meter)) return unsupported(drums ? 'generate_drums' : 'generate_midi', `Invalid timeSignature '${meter}'`, 'unsupported_value', 'Pass timeSignature as N/D (e.g. 3/4, 6/8), from_project, or omit it.');
    const key = `${getCurrentCoreProject()?.id}:${t.id}`;
    const now = Date.now();
    if (!drums && now - (active.get(key) ?? -Infinity) < 5000) return failure('generate_midi', 'Generation already in progress for this track. Please wait for it to complete.');
    if (!drums) active.set(key, now);
    return job(name, params, (check) => generateCoreMidiNow({ ...params, ...(drums ? { role: 'drums' } : {}) }, t.id, check), check);
  } catch (err) { return failure(name, messageOf(err)); }
};

async function createTrack(name: string, role: string, sceneId: string): Promise<string> {
  const result = await callCore('dsl_track_create', { name, role, sceneId });
  if (!result.success) throw new Error(result.error ?? result.message);
  const id = result.changes?.trackId;
  if (typeof id !== 'string') throw new Error('Track creation returned no track id.');
  return id;
}

async function rollback(trackId: string, check: Check): Promise<void> {
  check(); // a cancelled job must never delete from another open project
  const result = await callCore('dsl_track_delete', { trackId });
  if (!result.success) throw new Error(`Rollback failed: ${result.error ?? result.message}; the new track remains.`);
}

const addInstrument: Handler = async (params) => {
  const name = text(params.name), role = text(params.role), prompt = text(params.prompt);
  if (!name || !role || !prompt) return failure('add_instrument', 'add_instrument requires name, role, and prompt');
  try {
    const scene = coreSceneFor(documentNow(), undefined);
    if (!scene) return failure('add_instrument', 'No active scene');
    return job('add_instrument', params, async (check) => {
      const id = await createTrack(name, role, scene.id);
      try {
        check();
        const owned = coreOwnedTrack('add_instrument', id);
        if (!owned.ok) throw new Error(owned.fail.message);
        await invokeOwnerHost(owned.owner, 'setSceneData', [scene.id, `track:${id}:prompt`, prompt]);
        check();
        const result = await generateCoreMidiNow(params, id, check);
        if (!result.success) throw new Error(result.error ?? result.message);
        return { success: true, action: 'add_instrument', message: `Added ${role} track '${name}' with generated MIDI`,
          changes: { trackName: name, role, trackId: id, notesGenerated: result.changes?.notes_generated ?? null },
          events: [makeDomainEvent('track:created', { sceneId: scene.id, trackId: id, engineTrackId: id, role, displayName: name, kind: 'synth' }), ...(result.events ?? []), makeDomainEvent('workflow:completed', { workflow: 'add_instrument', success: true, childEventCount: 1 + (result.events?.length ?? 0), summary: `Added ${role} track '${name}' with generated MIDI` })] };
      } catch (err) {
        await rollback(id, check);
        return failure('add_instrument', `MIDI generation failed: ${messageOf(err)}`);
      }
    });
  } catch (err) { return failure('add_instrument', messageOf(err)); }
};

const fillImpl: Handler = async (params) => {
  const action = 'generate_fill';
  try {
    const family = text(params.family);
    if (family !== undefined && !FILL_FAMILIES.includes(family as FillFamily)) return unsupported(action, `Invalid fill family '${family}'`, 'Unsupported fill family', `Use one of: ${FILL_FAMILIES.join(', ')} (or omit for a random pick).`);
    const density = text(params.density);
    if (density !== undefined && !['sparse', 'medium', 'dense'].includes(density)) return unsupported(action, `Invalid fill density '${density}'`, 'Unsupported fill density', 'Use sparse, medium, or dense (or omit for a random pick).');
    const bars = Number(params.bars ?? 4);
    if (![2, 4, 8].includes(bars)) return unsupported(action, `Invalid fill length '${params.bars}'`, 'Unsupported fill bar count', 'Use one of: 2, 4, 8.');
    let scene = coreSceneFor(documentNow(), undefined);
    if (typeof params.sceneId === 'string' && params.sceneId.trim()) {
      const found = await findSceneBySelector(params.sceneId, 'dsl_generate_fill');
      if (!found.ok) return found.errorResult;
      scene = findCoreScene(documentNow().project, found.sceneId)?.scene ?? null;
    }
    if (!scene) return failure(action, 'No active scene');
    const check = projectCheck();
    const decision = decideFill({ seed: text(params.seed) ?? `fill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, barCount: bars as FillBarCount, family: family as FillFamily | undefined, density: density as FillDensityLevel | undefined });
    if (!decision.enabled) return failure(action, 'No eligible fill family');
    const built = buildFillMidi({ family: decision.family, params: { ...decision.params, timeSignature: `${scene.meter.num}/${scene.meter.den}` } });
    if (built.notes.length === 0) return noNotes(action, FILL_EMPTY, FILL_AGAIN);
    const role = decision.targetRoleFamily;
    const category = buildPresetCategory(role);
    const preset = await simulacrumPresetService.getRandomPreset(category);
    check();
    if (!preset) return unsupported(action, `No drum preset available for a ${role} fill`, 'No drum presets installed', 'Verify the Simulacrum preset library is staged under resources/presets/Simulacrum/.');
    const name = `Fill (${decision.family})`;
    const id = await createTrack(name, role, scene.id);
    try {
      await applyPreset(id, preset, check);
      check();
      const written = await callCore('midi_write_notes', { track: id, notes: built.notes.map((n) => ({ pitch: n.pitch, startBeat: Math.max(0, n.startBeatAbs - 1), durationBeats: n.durationBeats, velocity: n.velocity, channel: 0 })) });
      if (!written.success) throw new Error(written.error ?? written.message);
    } catch (err) { await rollback(id, check); return failure(action, `Failed to build the fill track: ${messageOf(err)}`); }
    return { success: true, action, message: `Added a ${decision.family} fill (${bars} bars) on new track '${name}'`,
      changes: { track: name, trackId: id, fillFamily: decision.family, density: decision.params.densityLevel, bars, presetName: preset.badgeName ?? preset.name, presetCategory: preset.category ?? category, noteCount: built.notes.length },
      events: [makeDomainEvent('track:created', { sceneId: scene.id, trackId: id, engineTrackId: id, role, displayName: name, kind: 'synth' }), makeDomainEvent('track:midi-written', { trackId: id, noteCount: built.notes.length })] };
  } catch (err) { return failure(action, messageOf(err)); }
};

const fill: Handler = async (params) => {
  try { return await runInCoreGenerationGuard(currentCoreGenerationGuard() ?? projectCheck(), () => fillImpl(params)); }
  catch (err) { return failure('generate_fill', messageOf(err)); }
};

const bulk: Handler = async (params) => {
  const action = 'generate_scene_midi_bulk';
  try {
    const check = currentCoreGenerationGuard() ?? projectCheck();
    check();
    let scene = coreSceneFor(documentNow(), undefined);
    if (typeof params.sceneId === 'string' && params.sceneId.trim()) {
      const gate = await findSceneBySelector(params.sceneId, action);
      check();
      if (!gate.ok) return gate.errorResult;
      scene = findCoreScene(documentNow().project, gate.sceneId)?.scene ?? null;
    }
    if (!scene) return failure(action, 'No active scene');
    const sceneId = scene.id;
    return job(action, params, async (check) => {
      const current = findCoreScene(documentNow().project, sceneId)?.scene;
      if (!current) return failure(action, 'Scene no longer exists.');
      const ids: string[] = [];
      for (const t of current.tracks) {
        if (params.onlyEmpty === false || (await notesFor(t.id)).length === 0) ids.push(t.id);
      }
      const generated: Array<{ trackId: string; success: boolean; message?: string; error?: string }> = [];
      const { ToolRegistry } = await import('../../services/tool-registry');
      for (const id of ids) {
        check();
        const reply = await ToolRegistry.getInstance().execute('dsl_generate_midi', { track: id, description: text(params.prompt) ?? '' });
        const jobId = reply.changes?.jobId;
        if (typeof jobId !== 'string') { generated.push({ trackId: id, success: reply.success, message: reply.message, error: reply.error }); continue; }
        try {
          const terminal = await JobManager.getInstance().waitForCompletion(jobId, 300000);
          check();
          generated.push({ trackId: id, success: terminal.status === 'completed', ...(terminal.error ? { error: terminal.error } : { message: `Track ${id} generated` }) });
        } catch (err) {
          check(); // timeout is per-track; a project switch cancels the whole workflow
          generated.push({ trackId: id, success: false, error: messageOf(err) });
        }
      }
      return { success: true, action, message: ids.length ? `Generated MIDI for ${generated.filter((r) => r.success).length}/${ids.length} track(s) in scene` : params.onlyEmpty !== false ? 'No empty tracks to generate' : 'Scene has no tracks', changes: { sceneId, generated } };
    }, check);
  } catch (err) { return failure(action, messageOf(err)); }
};

export const CORE_GENERATION_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  dsl_generate_midi: midiHandler(false), dsl_generate_drums: midiHandler(true), dsl_generate_fill: fill,
  generate_scene_midi_bulk: bulk, add_instrument: addInstrument,
};
