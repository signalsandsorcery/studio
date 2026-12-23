/**
 * J3 (S-871, D-499 headless parity): transition scenes on a project of the engine core.
 *
 * A transition IS a scene. On core its one generic fact is the scene's kind, `scene.setKind {type: "transition",
 * from, to}` (ADR 0006 D25): the endpoints are hard references the core keeps valid, and the app's scene DTO reads
 * `sceneType` / `transitionFromSceneId` / `transitionToSceneId` from it (core-dto-adapter.ts). Everything else a
 * transition means is app data, as on any scene (D-570: no S&S concept is added to the generic model): its colour
 * (`app.color`), genre (`app.genre`), key and chords, its contract prompt (the scene's contract data), and the
 * Transition Designer's crossfade / fade records, which are the owning panel's scene data
 * (`track:<layer>:crossfade`, `track:<layer>:fade`, the shapes in shared/transition/*-meta.ts, the panels' own).
 *
 *   - `coreCreateTransitionScene`: one scene in the TARGET's key and meter (scene_create's core body), marked as a
 *     transition with its genre and the relaxed, target-anchored contract (generateTransitionContract, the same LLM
 *     prompt and deterministic fallback as v1), then made loop-a's active scene; ONE undo step for the document
 *     writes (the caller's write context);
 *   - the designer's pools (the from / to scene's tracks of the four panel families, v1's narrowing:
 *     core-track-import.ts `coreImportCandidates`), its records (every family panel's scene data in the transition)
 *     and the "used once" set;
 *   - `coreCreateTransitionLayer`: one layer, the source copied into the transition (the core's track.copyToScene),
 *     then ONE batch: at the end of the scene, out of any bus, named v1's way ("<name> (xf out)", "(alt)"), its
 *     provenance, the panel's default level, the bridge notes in place of the copied part; then its volume curve
 *     (`track.setVolumeAutomation`), all in the caller's group;
 *   - removal is `track.remove` of the member layers in one batch: a layer's records are its own entity data on core
 *     (D27), so they leave with it and come back with an undo.
 * Nothing here reads or writes the music DB (D-488) or calls the legacy engine (D-452).
 */

import { randomUUID } from 'crypto';
import type { PluginMidiNote } from '../../shared/types/plugin-sdk.types';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { TICKS_PER_QUARTER, coreScenes, findCoreScene, findCoreTrack, type CoreDocument, type CoreNote, type CoreScene, type CoreTrack } from './core-document';
import { META_REGISTRY, coreSceneGenre, metaPatchIntent } from './core-meta';
import { chordIntents, coreChordsFromLegacy, kindIntent } from './core-chords';
import { submitCoreIntents, currentCoreWrite } from './core-write-context';
import { corePanelDataPort, type CorePanelDataCaller } from './core-panel-data-port';
import {
  captureCoreOperationGuard, composeCoreOperationGuards, coreOperationBindingKey, CoreOperationCancelledError,
  currentCoreOperationGuard, runInCoreOperationGuard, type CoreOperationGuard,
} from './core-operation-guard';
import { getCurrentCoreProject } from './core-project-state';
import { coreHostingKit as kit, type CoreHostingCall } from './core-plugin-hosting';
import { coreImportCandidates } from './core-track-import';
import { readCoreMusicalContextFor } from './core-musical-context';
import { sliderToDb } from '../../shared/utils/volume-conversion';
import { parseCrossfadePairs, type CrossfadePairMeta } from '../../shared/transition/crossfade-meta';
import { parseFades, type FadeEntry } from '../../shared/transition/fade-meta';

/** v1's transition colour (transition-scene-service.ts). */
export const CORE_TRANSITION_COLOR = '#9333EA';
export const CORE_ALLOWED_TRANSITION_BARS: readonly number[] = [2, 4, 8, 16];

export type CoreTransitionFamily = 'synth' | 'drum' | 'instrument' | 'loops';
/** The four Transition Designer families and their panels (transition-designer-service.ts FAMILY_PLUGIN_IDS). */
export const CORE_FAMILY_PLUGIN_IDS: Readonly<Record<CoreTransitionFamily, string>> = {
  synth: '@signalsandsorcery/synth-generator',
  drum: '@signalsandsorcery/drum-generator',
  instrument: '@signalsandsorcery/instrument-generator',
  loops: '@signalsandsorcery/loops',
};
export const CORE_TRANSITION_FAMILIES: readonly CoreTransitionFamily[] = ['synth', 'drum', 'instrument', 'loops'];
export const CORE_MAX_TRACKS_PER_FAMILY = 16;
/** The panels' default layer level (a slider 0.75), set before a curve (v1's double-attenuation guard). */
const LAYER_LEVEL_DB = sliderToDb(0.75);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------------------------------------------
// Transition scenes
// ---------------------------------------------------------------------------------------------------------------

export interface CoreTransition {
  scene: CoreScene;
  from: string;
  to: string;
}

/** The scene as a transition (its kind), or null for a regular scene. */
export function coreTransitionOf(scene: CoreScene): CoreTransition | null {
  const k = scene.kind as { type?: unknown; from?: unknown; to?: unknown };
  if (k?.type !== 'transition' || typeof k.from !== 'string' || typeof k.to !== 'string') return null;
  return { scene, from: k.from, to: k.to };
}

export function coreTransitions(doc: CoreDocument): CoreTransition[] {
  return coreScenes(doc.project)
    .map((p) => coreTransitionOf(p.scene))
    .filter((t): t is CoreTransition => t !== null);
}

function keyLabel(scene: CoreScene | null | undefined): string | null {
  return scene?.key ? `${scene.key.tonic} ${scene.key.mode || 'major'}` : null;
}

function meterLabel(scene: CoreScene): string {
  return `${scene.meter.num}/${scene.meter.den}`;
}

export interface CoreCreateTransitionResult {
  success: boolean;
  error?: string;
  partial?: boolean;
  scene?: {
    id: string;
    engineSceneId: string;
    name: string;
    displayName: string;
    sceneType: 'transition';
    transitionFromSceneId: string;
    transitionToSceneId: string;
    barLength: number;
    timeSignature: string;
    key: string;
  };
}

type Execute = (name: string, params: Record<string, unknown>) => Promise<OperationResult>;

async function coreHandler(name: string, params: Record<string, unknown>): Promise<OperationResult> {
  const { CORE_TOOL_HANDLERS } = await import('../tools/core/core-tool-handlers');
  const h = CORE_TOOL_HANDLERS[name];
  if (!h) return { success: false, action: name, message: `${name} has no core handler`, error: 'unsupported_in_core_project' };
  return h(params);
}

/**
 * v1's createTransitionScene (transition-scene-service.ts) on core: the TARGET's key and meter, `<from> → <to>`, v1's
 * colour, the transition kind, the target's genre, the relaxed contract (an LLM that is unavailable still leaves a
 * deterministic in-key progression: `partial`), the contract prompt; then the scene is made active (v1's
 * createSceneWithEngine did). The caller runs it inside one write context (a tool's execute or an IPC's user intent).
 */
export async function coreCreateTransitionScene(fromSceneId: string, toSceneId: string, barLength: number, execute: Execute = coreHandler): Promise<CoreCreateTransitionResult> {
  if (!CORE_ALLOWED_TRANSITION_BARS.includes(barLength)) {
    return { success: false, error: `barLength must be one of ${CORE_ALLOWED_TRANSITION_BARS.join(', ')} — got ${barLength}` };
  }
  if (!getCurrentCoreProject()) return { success: false, error: 'No core project is open.' };
  const message = 'Transition creation was superseded by a project change.';
  const binding = coreOperationBindingKey();
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard(message), () => {
    if (coreOperationBindingKey() !== binding) throw new CoreOperationCancelledError(message);
  });
  try {
    check();
    return await runInCoreOperationGuard(check, () => createBoundTransition(fromSceneId, toSceneId, barLength, execute, check));
  } catch (error) {
    if (error instanceof CoreOperationCancelledError) return { success: false, error: error.message };
    throw error;
  }
}

async function createBoundTransition(fromSceneId: string, toSceneId: string, barLength: number,
    execute: Execute, check: CoreOperationGuard): Promise<CoreCreateTransitionResult> {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return { success: false, error: 'The project document is not loaded yet.' };
  const from = findCoreScene(doc.project, fromSceneId)?.scene;
  if (!from) return { success: false, error: `Source scene not found in current project: ${fromSceneId}` };
  const to = toSceneId === fromSceneId ? from : findCoreScene(doc.project, toSceneId)?.scene;
  if (!to) return { success: false, error: `Target scene not found in current project: ${toSceneId}` };
  const fromKey = keyLabel(from) ?? 'C major';
  const toKey = keyLabel(to) ?? 'C major';
  const meter = meterLabel(to);
  const name = `${from.name} → ${to.name}`;

  const created = await execute('scene_create', { name, barLength, timeSignature: meter, color: CORE_TRANSITION_COLOR });
  check();
  const id = typeof created.changes?.sceneId === 'string' ? created.changes.sceneId : '';
  if (!created.success || !id) return { success: false, error: `Failed to create transition scene: ${created.message || created.error || 'unknown'}` };
  const scene = findCoreScene(activeCoreDocument()?.doc.project ?? doc.project, id)?.scene;
  if (!scene) return { success: false, error: 'The new engine did not show the scene it created' };

  // the kind and the target's genre: one batch (the endpoints are other scenes, never the transition itself)
  const intents: Array<{ command: string; params: Record<string, unknown> }> = [];
  const kind = kindIntent(id, { type: 'transition', from: from.id, to: to.id });
  if (!kind.ok) return { success: false, error: kind.error };
  intents.push(kind.intent);
  const genre = coreSceneGenre(to);
  if (genre) {
    const g = metaPatchIntent({ kind: 'scene', id }, { [META_REGISTRY.scene.genre]: genre });
    if (g.ok) intents.push(g.intent);
  }
  const marked = await submitCoreIntents(intents);
  check();
  if (!marked.ok) return { success: false, error: `The scene was created but not marked as a transition: ${marked.error}` };
  if (!marked.data.caughtUp) await kit.resyncStore();

  check();
  // the relaxed contract, in the target's key and meter (non-fatal, as v1)
  let partial = false;
  try {
    const { generateTransitionContract } = await import('../../music-engine/services/contract-prompt-service');
    check();
    const contract = await generateTransitionContract(fromKey, toKey, barLength, { genre, bpm: doc.project.tempo, timeSignature: meter });
    check();
    partial = !contract.success;
    const { writeCoreSceneContract } = await import('./core-scene-contract-service');
    check();
    const stored = await writeCoreSceneContract(id, `Transition from ${from.name} (${fromKey}) to ${to.name} (${toKey})`);
    check();
    if (!stored.success) {
      partial = true;
      console.warn(`[CoreTransition] the contract prompt of ${id} was not stored: ${stored.error ?? 'unknown'}`);
    }
    const chords = (contract.chords ?? [])
      .map((c, position) => {
        const [root, quality] = c.split(':');
        return root && quality !== undefined ? { root, quality, position } : null;
      })
      .filter((c): c is { root: string; quality: string; position: number } => c !== null);
    const key = contract.parameters?.key;
    const now = findCoreScene(kit.docOrThrow().project, id)?.scene;
    if (now && key && chords.length > 0) {
      const conv = coreChordsFromLegacy({ key: { tonic: key.tonic, mode: key.mode }, chords, locked: now.chords.locked, seed: now.chords.seed }, now);
      if (conv.ok) {
        const ci = chordIntents(id, now, { chords: conv.chords, key: conv.key });
        if (ci.length > 0) {
          const r = await submitCoreIntents(ci);
          check();
          if (!r.ok) {
            partial = true;
            console.warn(`[CoreTransition] the chords of ${id} were not stored: ${r.error}`);
          } else if (!r.data.caughtUp) await kit.resyncStore();
        }
      } else {
        partial = true;
        console.warn(`[CoreTransition] the contract's chords do not fit ${id}: ${conv.error}`);
      }
    }
  } catch (err: unknown) {
    if (err instanceof CoreOperationCancelledError) throw err;
    partial = true;
    console.warn(`[CoreTransition] contract generation failed (non-fatal): ${errText(err)}`);
  }

  // Generation may fail non-fatally, but a project change must stop activation.
  check();
  try {
    const active = await execute('scene_activate', { sceneId: id });
    if (!active.success) console.warn(`[CoreTransition] ${id} was created but not made active: ${active.message || active.error || 'unknown'}`);
  } catch (err: unknown) {
    if (err instanceof CoreOperationCancelledError) throw err;
    console.warn(`[CoreTransition] ${id} was created but not made active: ${errText(err)}`);
  }

  check();
  return {
    success: true,
    partial,
    scene: {
      id,
      engineSceneId: id,
      name,
      displayName: name,
      sceneType: 'transition',
      transitionFromSceneId: from.id,
      transitionToSceneId: to.id,
      barLength,
      timeSignature: meter,
      key: toKey,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The designer's pools and records
// ---------------------------------------------------------------------------------------------------------------

export interface CorePoolTrack {
  dbId: string;
  name: string;
  role: string | null;
  family: CoreTransitionFamily;
  pluginId: string;
  used: boolean;
}

export interface CoreTransitionRecords {
  complete: boolean;
  pairs: Array<CrossfadePairMeta & { family: CoreTransitionFamily }>;
  fades: Array<FadeEntry & { family: CoreTransitionFamily }>;
  used: Set<string>;
}

/** Who reads or writes a family panel's records: the call's actor and group (the tool's), in that panel's namespace. */
export function coreFamilyCaller(pluginId: string): CorePanelDataCaller {
  const ctx = currentCoreWrite();
  return { pluginId, actor: ctx?.actor ?? 'app', ...(ctx?.group !== undefined ? { group: ctx.group } : {}), projectRef: getCurrentCoreProject()?.id ?? '' };
}

/** Every family panel's crossfade and fade records in the transition (the panels' own parsers). */
export async function coreTransitionRecords(transitionSceneId: string): Promise<CoreTransitionRecords> {
  const port = corePanelDataPort();
  const out: CoreTransitionRecords = { complete: port !== null, pairs: [], fades: [], used: new Set() };
  if (!port) return out;
  for (const family of CORE_TRANSITION_FAMILIES) {
    let data: Record<string, unknown> = {};
    try {
      data = await port.getAll(coreFamilyCaller(CORE_FAMILY_PLUGIN_IDS[family]), { kind: 'scene', sceneId: transitionSceneId });
    } catch (err: unknown) {
      out.complete = false;
      console.warn(`[CoreTransition] the ${family} records of ${transitionSceneId} are unreadable: ${errText(err)}`);
      continue;
    }
    const pairs = parseCrossfadePairs(data);
    const fades = parseFades(data);
    // The shared parsers omit malformed entries and half-pairs. A pool based on those records may miss a used source.
    const layerCount = Object.keys(data).filter((key) => /^track:.+:(crossfade|fade)$/.test(key)).length;
    if (layerCount !== pairs.length * 2 + fades.length ||
        pairs.some((pair) => !pair.originSourceDbId || !pair.targetSourceDbId) ||
        fades.some(({ meta }) => !meta.sourceTrackDbId)) {
      out.complete = false;
    }
    for (const p of pairs) {
      out.pairs.push({ ...p, family });
      if (p.originSourceDbId) out.used.add(p.originSourceDbId);
      if (p.targetSourceDbId) out.used.add(p.targetSourceDbId);
    }
    for (const f of fades) {
      out.fades.push({ ...f, family });
      if (f.meta.sourceTrackDbId) out.used.add(f.meta.sourceTrackDbId);
    }
  }
  return out;
}

/** One scene's pairing pool across the four families (v1's narrowing; a consumed source is marked, not hidden). */
export function corePool(doc: CoreDocument, sceneId: string, used: ReadonlySet<string>): CorePoolTrack[] {
  const scene = findCoreScene(doc.project, sceneId)?.scene;
  if (!scene) return [];
  const out: CorePoolTrack[] = [];
  for (const family of CORE_TRANSITION_FAMILIES) {
    const pluginId = CORE_FAMILY_PLUGIN_IDS[family];
    for (const t of coreImportCandidates(scene, family === 'loops' ? 'sample' : 'midi', pluginId)) {
      out.push({ dbId: t.id, name: t.name, role: t.role, family, pluginId, used: used.has(t.id) });
    }
  }
  return out;
}

/** The read-only designer view of a transition, using the same records and eligibility rules as its write tools. */
export async function coreTransitionInspection(doc: CoreDocument, scene: CoreScene) {
  const transition = coreTransitionOf(scene);
  if (!transition) return undefined;

  const fromScene = findCoreScene(doc.project, transition.from)?.scene;
  const toScene = findCoreScene(doc.project, transition.to)?.scene;
  const summary = {
    from: transition.from,
    to: transition.to,
    key: keyLabel(scene) ?? keyLabel(toScene),
    bars: scene.lengthBars,
  };
  const unavailable = { ...summary, designerStatus: 'unavailable' as const };
  if (!fromScene || !toScene || activeCoreDocument()?.doc !== doc) return unavailable;

  const records = await coreTransitionRecords(scene.id);
  if (!records.complete || activeCoreDocument()?.doc !== doc) return unavailable;

  const fromPool = corePool(doc, fromScene.id, records.used);
  const toPool = corePool(doc, toScene.id, records.used);
  const entries = (pool: CorePoolTrack[], family: CoreTransitionFamily) => pool
    .filter((track) => track.family === family)
    .map(({ dbId, name, role, used }) => ({ dbId, name, role, used }));

  return {
    ...summary,
    designerStatus: 'ready' as const,
    crossfades: records.pairs.map((pair) => ({
      groupId: pair.groupId,
      family: pair.family,
      sliderPos: pair.sliderPos,
      origin: {
        layerDbId: pair.originDbId,
        sourceDbId: pair.originSourceDbId,
        sourceName: pair.originSourceName,
        soundLabel: pair.originSoundLabel,
      },
      target: {
        layerDbId: pair.targetDbId,
        sourceDbId: pair.targetSourceDbId,
        sourceName: pair.targetSourceName,
        soundLabel: pair.targetSoundLabel,
      },
    })),
    fades: records.fades.map(({ dbId, family, meta }) => ({
      layerDbId: dbId,
      family,
      direction: meta.direction,
      gesture: meta.gesture,
      ...(meta.effect ? { effect: meta.effect } : {}),
      sourceDbId: meta.sourceTrackDbId,
      sourceName: meta.sourceName,
      sliderPos: meta.sliderPos,
    })),
    pools: Object.fromEntries(CORE_TRANSITION_FAMILIES.map((family) => [family, {
      from: entries(fromPool, family),
      to: entries(toPool, family),
    }])),
  };
}

/** The transition's tracks of a family (its panel owns them). */
export function coreFamilyMembers(scene: CoreScene, family: CoreTransitionFamily): number {
  const pluginId = CORE_FAMILY_PLUGIN_IDS[family];
  return scene.tracks.filter((t) => kit.ownerOf(t) === pluginId).length;
}

/** The "Musical Context:" block v1's designer prefixed (transition-designer-service.ts buildTransitionMusicalContext). */
export async function coreTransitionContextBlock(sceneId: string): Promise<{ block: string; bars: number; bpm: number; timeSignature: string }> {
  const ctx = await readCoreMusicalContextFor(sceneId);
  if (!ctx) throw new Error('The project document is not loaded yet.');
  const chords = ctx.chordProgression.length > 0 ? ctx.chordProgression.map((c) => `${c.symbol} (beat ${c.startQn}-${c.endQn})`).join(', ') : 'none';
  const [num, den] = ctx.timeSignature.split('/').map(Number);
  const qnPerBar = num && den ? (4 * num) / den : 4;
  const lines = [
    'Musical Context:',
    `- Key: ${ctx.key} ${ctx.mode}`,
    `- BPM: ${ctx.bpm}`,
    `- Time Signature: ${ctx.timeSignature}`,
    `- Bars: ${ctx.bars}`,
    `- Genre: ${ctx.genre ?? 'unspecified'}`,
    `- Chord Progression: ${chords}`,
    `- Total clip length: ${ctx.bars * qnPerBar} quarter-note beats (${ctx.bars} bars of ${ctx.timeSignature})`,
  ];
  if (ctx.contractPrompt && ctx.contractPrompt.trim().length > 0) lines.push(`- Scene Contract: ${ctx.contractPrompt.trim()}`);
  lines.push('');
  return { block: lines.join('\n'), bars: ctx.bars, bpm: ctx.bpm, timeSignature: ctx.timeSignature };
}

/** A track's part in beats (the designer's endpoint read; an audio track or an empty clip: none). */
export async function coreEndpointNotes(trackId: string): Promise<PluginMidiNote[]> {
  const place = findCoreTrack(kit.docOrThrow().project, trackId);
  const store = peekCoreDocumentStore();
  if (!place || !store) return [];
  const r = await store.getClips([place.track.clipId]);
  if (!r.ok) return [];
  return (r.data[0]?.notes ?? []).map((n) => ({ pitch: n.pitch, startBeat: n.start / TICKS_PER_QUARTER, durationBeats: n.dur / TICKS_PER_QUARTER, velocity: n.vel, channel: 0 }));
}

/** A source's sound label for the caption: its panel's stored preset name, else "default" (v1's readTrackSound label). */
export async function coreSoundLabel(track: CoreTrack, sceneId: string): Promise<string> {
  const owner = kit.ownerOf(track);
  const port = corePanelDataPort();
  if (!owner || !port) return 'default';
  try {
    const v = await port.get(coreFamilyCaller(owner), { kind: 'scene', sceneId }, `track:${track.id}:presetName`);
    return typeof v === 'string' && v !== '' ? v : 'default';
  } catch {
    return 'default';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A layer
// ---------------------------------------------------------------------------------------------------------------

/** v1's layer name (track-row-copy.ts uniqueDisplayName with 'alt'): the name, else "<name> (alt)", "(alt 3)", ... */
function layerName(scene: CoreScene, base: string, exceptId: string): string {
  const taken = new Set(scene.tracks.filter((t) => t.id !== exceptId).map((t) => t.name));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const c = `${base} (alt${i === 2 ? '' : ` ${i}`})`;
    if (!taken.has(c)) return c;
  }
  return `${base} (${randomUUID().slice(0, 8)})`;
}

function noteOrder(a: CoreNote, b: CoreNote): number {
  return a.start - b.start || a.pitch - b.pitch || a.dur - b.dur || a.vel - b.vel;
}

export interface CoreLayer {
  dbId: string;
  engineTrackId: string;
  name: string;
  soundLabel: string;
}

/**
 * One MIDI layer: the source copied into the transition, placed and named, at the panels' default level, with the
 * bridge notes in place of its part, then its volume curve. In the caller's write context (its group). Throws on a
 * refusal; the caller takes out the layers it made.
 */
export async function coreCreateTransitionLayer(input: {
  source: CoreTrack;
  transition: CoreScene;
  notes: PluginMidiNote[];
  name: string;
  curve: Array<{ time: number; db: number }>;
}): Promise<CoreLayer> {
  const project = getCurrentCoreProject();
  if (!project) throw new Error('No project of the new engine is open');
  const owner = kit.ownerOf(input.source);
  const call: CoreHostingCall = { pluginId: owner ?? 'app', activeSceneId: input.transition.id, projectRef: project.id };
  const soundLabel = await coreSoundLabel(input.source, findCoreTrack(kit.docOrThrow().project, input.source.id)?.scene.id ?? input.transition.id);
  const asked = randomUUID();
  const r = await kit.facade(call, 'track.copyToScene', { sourceTrackId: input.source.id, destSceneId: input.transition.id, newSasTrackId: asked }, true);
  if (!r.ok) throw new Error(`The new engine could not copy '${input.source.name}': ${r.error}`);
  const id = isRecord(r.data) && typeof r.data.trackId === 'string' ? r.data.trackId : asked;
  const scene = findCoreScene(kit.docOrThrow().project, input.transition.id)?.scene ?? input.transition;
  const copy = scene.tracks.find((t) => t.id === id);
  if (!copy) throw new Error(`The new engine did not show the copy of '${input.source.name}'`);
  const store = peekCoreDocumentStore();
  const read = store ? await store.getClips([copy.clipId]) : null;
  const remove = read && read.ok ? [...(read.data[0]?.notes ?? [])].sort(noteOrder) : [];
  const add: CoreNote[] = input.notes
    .map((n) => ({ start: Math.max(0, Math.round(n.startBeat * TICKS_PER_QUARTER)), dur: Math.max(1, Math.round(n.durationBeats * TICKS_PER_QUARTER)), pitch: n.pitch, vel: n.velocity }))
    .sort(noteOrder);
  const name = layerName(scene, input.name, id);
  const meta = metaPatchIntent({ kind: 'track', id }, { [META_REGISTRY.track.importedFrom]: input.source.id });
  if (!meta.ok) throw new Error(meta.error);
  const intents: Array<{ command: string; params: Record<string, unknown> }> = [
    { command: 'track.move', params: { trackId: id, sceneId: scene.id, index: scene.tracks.length - 1, busId: null } },
    { command: 'track.rename', params: { trackId: id, name } },
    meta.intent,
    ...(Math.abs(copy.levelDb - LAYER_LEVEL_DB) > 1e-6 ? [{ command: 'mix.setLevel', params: { strip: id, levelDb: LAYER_LEVEL_DB } }] : []),
    ...(remove.length > 0 || add.length > 0 ? [{ command: 'clip.editNotes', params: { clipId: copy.clipId, remove, add } }] : []),
  ];
  const m = await submitCoreIntents(intents);
  if (!m.ok) {
    if (kit.maybeApplied(m)) await kit.resyncStore();
    await coreRemoveTracks([id]);
    throw new Error(`The layer for '${input.source.name}' could not be placed: ${m.error}`);
  }
  if (!m.data.caughtUp) await kit.resyncStore();
  const v = await kit.facade(call, 'track.setVolumeAutomation', { trackId: id, points: input.curve }, false);
  const refused = !v.ok || (isRecord(v.data) && v.data.success === false);
  if (refused) {
    await coreRemoveTracks([id]);
    throw new Error(`Could not apply the volume curve on '${name}': ${!v.ok ? v.error : 'the new engine did not find the track'}`);
  }
  return { dbId: id, engineTrackId: id, name, soundLabel };
}

/** Write a layer's volume curve over the one it has, in the caller's write context. Throws on a refusal. */
export async function coreSetLayerCurve(trackId: string, transitionSceneId: string, pluginId: string, points: Array<{ time: number; db: number }>): Promise<void> {
  const project = getCurrentCoreProject();
  if (!project) throw new Error('No project is open');
  const r = await kit.facade({ pluginId, activeSceneId: transitionSceneId, projectRef: project.id }, 'track.setVolumeAutomation', { trackId, points }, false);
  if (!r.ok || (isRecord(r.data) && r.data.success === false)) throw new Error(!r.ok ? r.error : 'the engine did not find the layer');
}

/** A loop layer's audio effect (the loops panel's audio transitions; 'fade' = the loop as it is). */
export type CoreLoopEffect = 'fade' | 'stutter' | 'chopped' | 'delay' | 'filter' | 'tape-stop';

/**
 * J8 (S-871): one LOOP layer, v1's placeLoopInTransition on core: the source loop's sample (its `app.sample` record),
 * optionally re-rendered with the effect (the loops panel's renderSampleEffect: the audio tool in a scratch scope, no
 * library row), fitted to the transition's bars and tempo (best effort, as the panel), placed as a sample track of the
 * loops panel in the transition (createSampleTrack: the core imports the file into the package), then its volume curve.
 * In the caller's write context (its group). The core host handlers run with a call naming the transition as the
 * active scene, so the fit and the placement target it whatever the deck shows.
 */
export async function coreCreateLoopTransitionLayer(input: {
  source: CoreTrack;
  transition: CoreScene;
  effect: CoreLoopEffect;
  /** filter / tape-stop: which way the effect travels (the fade's direction; a crossfade side is 'in' / 'out'). */
  direction: 'in' | 'out';
  bars: number;
  bpm: number;
  curve: Array<{ time: number; db: number }>;
}): Promise<CoreLayer> {
  const project = getCurrentCoreProject();
  if (!project) throw new Error('No project of the new engine is open');
  const { coreSampleRecord, CORE_SAMPLE_HANDLERS } = await import('./core-sample-tracks');
  const rec = coreSampleRecord(input.source);
  if (!rec) throw new Error('The source loop is no longer available.');
  const call: CoreHostingCall = { pluginId: CORE_FAMILY_PLUGIN_IDS.loops, activeSceneId: input.transition.id, projectRef: project.id };
  const handler = (name: string): ((c: CoreHostingCall, a: readonly unknown[]) => Promise<unknown>) => {
    const h = CORE_SAMPLE_HANDLERS[name];
    if (!h) throw new Error(`the core ${name} is missing`);
    return h;
  };
  let sampleId = rec.sampleId;
  if (input.effect !== 'fade') {
    const sweepUp = input.direction !== 'in';
    const spec: Record<string, unknown> = {
      effect: input.effect,
      bars: input.bars,
      bpm: input.bpm,
      ...(input.effect === 'filter' ? { filterType: 'highpass', startHz: sweepUp ? 20 : 2400, endHz: sweepUp ? 2400 : 20 } : {}),
      ...(input.effect === 'tape-stop' ? { tapeDirection: input.direction === 'in' ? 'start' : 'stop', tapeSpanSeconds: (60 / input.bpm) * 4 } : {}),
    };
    const rendered = await handler('renderSampleEffect')(call, [sampleId, spec]);
    if (!isRecord(rendered) || typeof rendered.id !== 'string') throw new Error(`The ${input.effect} render of '${input.source.name}' answered no sample`);
    sampleId = rendered.id;
  } else if ([2, 4, 8, 16].includes(input.bars)) {
    // Fit to the TRANSITION's loop (best effort, like the panel); an effect render is made at its bars already.
    try {
      const fitted = await handler('fitSampleToScene')(call, [sampleId]);
      if (isRecord(fitted) && typeof fitted.id === 'string') sampleId = fitted.id;
    } catch (err: unknown) {
      console.warn(`[CoreTransition] the loop '${input.source.name}' was placed unfitted: ${errText(err)}`);
    }
  }
  const created = await handler('createSampleTrack')(call, [sampleId]);
  if (!isRecord(created) || typeof created.id !== 'string') throw new Error(`The loop layer for '${input.source.name}' was not created`);
  const id = created.id;
  const name = typeof created.name === 'string' ? created.name : input.source.name;
  const v = await kit.facade(call, 'track.setVolumeAutomation', { trackId: id, points: input.curve }, false);
  const refused = !v.ok || (isRecord(v.data) && v.data.success === false);
  if (refused) {
    await coreRemoveTracks([id]);
    throw new Error(`Could not apply the volume curve on '${name}': ${!v.ok ? v.error : 'the new engine did not find the track'}`);
  }
  return { dbId: id, engineTrackId: id, name, soundLabel: rec.filename || input.source.name };
}

/** Take tracks out in one batch (the ones still in the document); a refusal is logged, never thrown. */
export async function coreRemoveTracks(ids: readonly string[]): Promise<string[]> {
  const doc = activeCoreDocument()?.doc;
  const present = doc ? ids.filter((id) => findCoreTrack(doc.project, id) !== null) : [];
  if (present.length === 0) return [];
  const r = await submitCoreIntents(present.map((id) => ({ command: 'track.remove', params: { trackId: id } })));
  if (!r.ok) {
    if (kit.maybeApplied(r)) await kit.resyncStore();
    throw new Error(r.error);
  }
  if (!r.data.caughtUp) await kit.resyncStore();
  return present;
}

/** Store a layer's record in its family panel's namespace (the transition scene's data, the caller's group). */
export async function coreWriteLayerRecord(pluginId: string, transitionSceneId: string, layerId: string, kind: 'crossfade' | 'fade', value: unknown): Promise<void> {
  const port = corePanelDataPort();
  if (!port) throw new Error('panel data storage is not available');
  await port.set(coreFamilyCaller(pluginId), { kind: 'scene', sceneId: transitionSceneId }, `track:${layerId}:${kind}`, value);
}
