/**
 * J2 (S-871, D-499 headless parity): copying a track across scenes, and the panels' import readers, on a project of
 * the engine core. Every read comes from the open document (the S3 store); the one write is the core's own copy.
 *
 * Readers (the panels' Import button, the Transition Designer's pickers; core-host-methods.ts routes them here):
 *   - `listImportableTracks(opts)`: the OTHER scenes' tracks of the calling panel's family, each with v1's gate
 *     (`evaluateTrackImport`: key for pitched parts, length / tempo for audio, a shorter MIDI part tiles), "Already
 *     imported" when the active scene holds a copy of it (`meta['app.importedFrom']`), and with `includeSameScene`
 *     the active scene's MIDI tracks of the other panels (the re-sound source);
 *   - `listSceneFamilyTracks(sceneId)`: one scene's tracks of the panel's family, ungated (a transition's scenes
 *     differ in key on purpose), with each track's generation prompt (its owner's `track:<id>:prompt` scene data).
 * The family rule is v1's (`loadImportCandidateRows`): loops see sample tracks (`meta['app.sample']`), stems see audio
 * tracks (an audio clip, no library sample), a MIDI panel sees the MIDI tracks it owns, and a track no panel owns
 * by its harmonicity (drum panel: neutral, synth panel: harmonic, any other panel: none).
 *
 * The copy (`coreCopyTrackIntoScene`, the `import_track_from_scene` tool's core body), ONE undo step (the call's
 * write context, one D26 group):
 *   1. the core's `track.copyToScene {sourceTrackId, destSceneId, newSasTrackId}`: the track's whole value with fresh
 *      ids (clip and notes, chain with every slot's state, mix, the volume lane, meta, every panel's entity data), no
 *      audio clips (ADR 0006 M8);
 *   2. one batch: `track.move` to the end of the destination scene, onto the owner's panel bus there (v1's
 *      routeTrackToEngagedPanelBus / routeSampleTrackToLoopsBus: only a bus the panel already uses, never a new one);
 *      `track.rename` to v1's name rule (the source's name, else "<name> (imported)", "(imported 3)", ...); one
 *      `meta.patch` (`app.importedFrom` = the source, the importing panel as `app.owner`, the transition-layer keys
 *      cleared as v1 cleared those columns); the source's audio clips again on the same package blobs (fresh clip
 *      ids, no file read); a shorter MIDI part tiled to fill the destination (one `clip.editNotes` adding the
 *      repeats). If the batch fails the copy is taken out again (`track.remove`, same group) and nothing is left.
 * Nothing here reads or writes the music DB (D-488) or touches a v1 project (D-452).
 */

import { randomUUID } from 'crypto';
import {
  type ImportCandidateScene,
  type ImportCandidateTrack,
  type ListImportableTracksOptions,
  type SceneFamilyTrack,
} from '../../shared/types/plugin-sdk.types';
import { evaluateTrackImport, type ImportGateResult } from '../../music-engine/services/track-import-gate';
import { familyFromProvenanceAndRole, type LayerFamilyTag } from '../../music-engine/services/layer-family-resolver';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { TICKS_PER_QUARTER, coreScenes, findCoreScene, findCoreTrack, type CoreDocument, type CoreNote, type CoreScene, type CoreTrack } from './core-document';
import { META_REGISTRY, coreTrackRole, metaPatchIntent } from './core-meta';
import { submitCoreIntents } from './core-write-context';
import { corePanelDataPort } from './core-panel-data-port';
import { getCurrentCoreProject } from './core-project-state';
import { coreHostingKit as kit, type CoreHostingCall, type CoreHostingHandler } from './core-plugin-hosting';
import { coreSampleRecord } from './core-sample-tracks';
import type { CoreWriteFailure } from './core-intents';

export type CoreImportFamily = 'midi' | 'sample' | 'audio';

const LOOPS_PANEL = '@signalsandsorcery/loops';
const STEMS_PANEL = '@signalsandsorcery/stems';
const DRUM_PANEL = '@signalsandsorcery/drum-generator';
const SYNTH_PANEL = '@signalsandsorcery/synth-generator';
/** The core writes this on a performance deck's clone (core-meta.ts CORE_RESERVED_META_KEYS): never an import source. */
const DECK_CLONE_MARK = 'app.sasDeckClone';
const IMPORTED_FROM = META_REGISTRY.track.importedFrom;
const OWNER = META_REGISTRY.track.owner;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** v1's family of a panel (`familyForPlugin`): loops import sample tracks, stems audio tracks, the rest MIDI tracks. */
export function coreImportFamilyForPlugin(pluginId: string): CoreImportFamily {
  if (pluginId === LOOPS_PANEL) return 'sample';
  if (pluginId === STEMS_PANEL) return 'audio';
  return 'midi';
}

/** A core track's import kind: a library sample recorded is a sample track, an audio clip of its own an audio track. */
export function coreTrackImportKind(track: CoreTrack): CoreImportFamily {
  if (coreSampleRecord(track) !== null) return 'sample';
  if (track.audioClips.length > 0) return 'audio';
  return 'midi';
}

/** The track's stored layer family (`meta['app.layerFamily']`, setTrackRole's), or null. */
function storedLayerFamily(track: CoreTrack): LayerFamilyTag | null {
  const v = track.meta[META_REGISTRY.track.layerFamily];
  return v === 'neutral' || v === 'harmonic' ? v : null;
}

/** v1's per-panel narrowing of one scene's tracks (`loadImportCandidateRows`), on the document. */
export function coreImportCandidates(scene: CoreScene, family: CoreImportFamily, pluginId: string): CoreTrack[] {
  return scene.tracks.filter((t) => {
    const kind = coreTrackImportKind(t);
    if (kind !== family) return false;
    if (family !== 'midi') return true;
    const owner = kit.ownerOf(t);
    if (owner) return owner === pluginId;
    const fam = storedLayerFamily(t) ?? familyFromProvenanceAndRole(null, coreTrackRole(t), null) ?? 'harmonic';
    if (pluginId === DRUM_PANEL) return fam === 'neutral';
    if (pluginId === SYNTH_PANEL) return fam === 'harmonic';
    return false;
  });
}

function keyString(scene: CoreScene): string | null {
  return scene.key ? (scene.key.mode ? `${scene.key.tonic} ${scene.key.mode}` : scene.key.tonic) : null;
}

/** v1's import gate (`evaluateTrackImport`) over the document: one tempo per project, the scenes' keys and lengths. */
export function coreImportGate(doc: CoreDocument, track: CoreTrack, source: CoreScene, dest: CoreScene): ImportGateResult {
  const kind = coreTrackImportKind(track);
  const tempo = doc.project.tempo;
  return evaluateTrackImport({
    source: {
      role: kind === 'midi' ? coreTrackRole(track) : null,
      pluginId: kind === 'sample' ? LOOPS_PANEL : kind === 'audio' ? STEMS_PANEL : kit.ownerOf(track),
      layerFamily: kind === 'sample' ? 'neutral' : kind === 'audio' ? null : storedLayerFamily(track),
      kind: kind === 'sample' ? 'sample' : 'synth',
      contentType: kind,
      bars: source.lengthBars,
    },
    sourceScene: { key: keyString(source) },
    destScene: { key: keyString(dest), bars: dest.lengthBars, tempo },
    sourceTempo: tempo,
  });
}

/**
 * v1's one same-scene gate (scene-context.ts `sameScenePortBlocked`): the drum panel cannot re-sound a melodic part (a
 * harmonic source by its owner, else its stored family or role); every other pairing is allowed.
 */
function sameSceneBlocked(destPluginId: string, track: CoreTrack): boolean {
  if (destPluginId !== DRUM_PANEL) return false;
  const owner = kit.ownerOf(track);
  if (owner === DRUM_PANEL) return false;
  if (owner === SYNTH_PANEL || owner === '@signalsandsorcery/instrument-generator') return true;
  const fam = storedLayerFamily(track) ?? familyFromProvenanceAndRole(null, coreTrackRole(track), null) ?? 'harmonic';
  return fam !== 'neutral';
}

/** The user's scenes, in document order (a performance deck's clones are not scenes a panel imports from). */
function userScenes(doc: CoreDocument): CoreScene[] {
  return coreScenes(doc.project)
    .map((p) => p.scene)
    .filter((s) => !(DECK_CLONE_MARK in s.meta));
}

/** The source tracks the scene already holds a copy of (v1's provenance column, migration 072). */
function importedInto(scene: CoreScene): Set<string> {
  const out = new Set<string>();
  for (const t of scene.tracks) {
    const v = t.meta[IMPORTED_FROM];
    if (typeof v === 'string' && v !== '') out.add(v);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The panels' readers
// ---------------------------------------------------------------------------------------------------------------

const listImportableTracks: CoreHostingHandler = async (call, [rawOpts]): Promise<ImportCandidateScene[]> => {
  const doc = activeCoreDocument()?.doc;
  if (!doc || !call.activeSceneId) return [];
  const dest = findCoreScene(doc.project, call.activeSceneId)?.scene;
  if (!dest) return [];
  const opts: ListImportableTracksOptions = isRecord(rawOpts) ? (rawOpts as ListImportableTracksOptions) : {};
  const family = opts.family === 'midi' || opts.family === 'sample' || opts.family === 'audio' ? opts.family : coreImportFamilyForPlugin(call.pluginId);
  const already = importedInto(dest);
  const out: ImportCandidateScene[] = [];
  for (const scene of userScenes(doc)) {
    if (scene.id === dest.id) continue;
    const rows = coreImportCandidates(scene, family, call.pluginId);
    if (rows.length === 0) continue;
    const tracks = rows.map((t): ImportCandidateTrack => {
      const gate = coreImportGate(doc, t, scene, dest);
      const role = coreTrackImportKind(t) === 'midi' ? coreTrackRole(t) : null;
      const imported = already.has(t.id);
      return {
        trackId: t.id,
        dbId: t.id,
        name: t.name,
        ...(role ? { role } : {}),
        importable: imported ? false : gate.allowed,
        ...(imported ? { disabledReason: 'Already imported' } : gate.allowed ? {} : { disabledReason: gate.reason }),
      };
    });
    out.push({ sceneId: scene.id, sceneName: scene.name, tracks });
  }
  // v1's cross-panel re-sound source: the active scene's MIDI tracks of OTHER panels (only the harmonic → drum gate)
  if (opts.includeSameScene === true && family === 'midi') {
    const others = dest.tracks.filter((t) => coreTrackImportKind(t) === 'midi' && kit.ownerOf(t) !== null && kit.ownerOf(t) !== call.pluginId);
    if (others.length > 0) {
      out.unshift({
        sceneId: dest.id,
        sceneName: 'This scene — other panels',
        sameScene: true,
        tracks: others.map((t): ImportCandidateTrack => {
          const role = coreTrackRole(t);
          const blocked = sameSceneBlocked(call.pluginId, t);
          return {
            trackId: t.id,
            dbId: t.id,
            name: t.name,
            ...(role ? { role } : {}),
            importable: !blocked,
            ...(blocked ? { disabledReason: 'The Drum panel needs a percussive role — a melodic part has no drum kit.' } : {}),
          };
        }),
      });
    }
  }
  return out;
};

/** A track's generation prompt: its owner's `track:<id>:prompt` scene data (absent, unreadable: none). */
async function promptOf(call: CoreHostingCall, scene: CoreScene, track: CoreTrack): Promise<string | undefined> {
  const owner = kit.ownerOf(track);
  const port = corePanelDataPort();
  if (!owner || !port) return undefined;
  try {
    const v = await port.get({ pluginId: owner, actor: `plugin:${call.pluginId}`, projectRef: call.projectRef }, { kind: 'scene', sceneId: scene.id }, `track:${track.id}:prompt`);
    return typeof v === 'string' && v !== '' ? v : undefined;
  } catch {
    return undefined;
  }
}

const listSceneFamilyTracks: CoreHostingHandler = async (call, [sceneId]): Promise<SceneFamilyTrack[]> => {
  const doc = activeCoreDocument()?.doc;
  const id = typeof sceneId === 'string' ? sceneId : '';
  const scene = doc && id ? findCoreScene(doc.project, id)?.scene : undefined;
  if (!scene) return [];
  const rows = coreImportCandidates(scene, coreImportFamilyForPlugin(call.pluginId), call.pluginId);
  const out: SceneFamilyTrack[] = [];
  for (const t of rows) {
    const role = coreTrackImportKind(t) === 'midi' ? coreTrackRole(t) : null;
    const prompt = await promptOf(call, scene, t);
    out.push({ dbId: t.id, name: t.name, ...(role ? { role } : {}), ...(prompt !== undefined ? { prompt } : {}) });
  }
  return out;
};

export const CORE_TRACK_IMPORT_HOST_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  listImportableTracks,
  listSceneFamilyTracks,
};

// ---------------------------------------------------------------------------------------------------------------
// The copy (the import_track_from_scene tool's core body)
// ---------------------------------------------------------------------------------------------------------------

/** v1's import name (track-row-copy.ts `uniqueDisplayName`): the name, else "<name> (imported)", "(imported 3)", ... */
export function coreImportName(scene: CoreScene, base: string, exceptId?: string): string {
  const taken = new Set(scene.tracks.filter((t) => t.id !== exceptId).map((t) => t.name));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} (imported${i === 2 ? '' : ` ${i}`})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base} (${randomUUID().slice(0, 8)})`;
}

/** The owner's panel bus in a scene (only one it already uses: an import never engages a bus). */
function busFor(scene: CoreScene, owner: string | null): string | null {
  if (!owner) return null;
  return kit.panelBusIdOf(scene, owner);
}

function noteOrder(a: CoreNote, b: CoreNote): number {
  return a.start - b.start || a.pitch - b.pitch || a.dur - b.dur || a.vel - b.vel;
}

/** A scene's length in ticks (its meter, the core's 960 PPQ). */
function sceneTicks(scene: CoreScene): number {
  return Math.round(((scene.lengthBars * 4 * scene.meter.num) / scene.meter.den) * TICKS_PER_QUARTER);
}

export interface CoreTrackCopyInput {
  source: CoreTrack;
  sourceScene: CoreScene;
  dest: CoreScene;
  /** The panel that owns the copy (the importing panel; else the source's owner). */
  owner: string | null;
  gate: ImportGateResult;
}

export type CoreTrackCopyResult =
  | { ok: true; trackId: string; name: string; tiled: boolean; tileFactor: number; kind: CoreImportFamily; busId: string | null }
  | { ok: false; stage: 'copy' | 'place' | 'read'; failure: CoreWriteFailure | { error: string; errorCode?: string; retryable?: boolean } };

/** Take a copy out again after a failed placement (an uncertain outcome is read back first). */
async function takeOut(newId: string, failed: CoreWriteFailure): Promise<void> {
  if (kit.maybeApplied(failed)) await kit.resyncStore();
  const doc = activeCoreDocument()?.doc;
  if (!doc || !findCoreTrack(doc.project, newId)) return;
  const r = await submitCoreIntents([{ command: 'track.remove', params: { trackId: newId } }]);
  if (!r.ok) {
    if (kit.maybeApplied(r)) await kit.resyncStore();
    console.warn(`[CoreTrackImport] the copy ${newId} could not be taken out again: ${r.error ?? r.errorCode ?? 'unknown'}`);
  } else if (!r.data.caughtUp) await kit.resyncStore();
}

/**
 * The copy, in the CALLER's write context (a tool's execute, or a panel's hosting write): one undo step. The caller
 * has gated it (`coreImportGate`) and resolved the scenes and the track.
 */
export async function coreCopyTrackIntoScene(input: CoreTrackCopyInput): Promise<CoreTrackCopyResult> {
  const { source, sourceScene, dest, owner, gate } = input;
  const project = getCurrentCoreProject();
  if (!project) return { ok: false, stage: 'copy', failure: { error: 'No project of the new engine is open', errorCode: 'NO_PROJECT' } };
  const kind = coreTrackImportKind(source);
  // the source's notes, read BEFORE the copy (a tiled part adds repeats of exactly these)
  let notes: CoreNote[] = [];
  const tiled = kind === 'midi' && gate.requiresTiling === true && (gate.tileFactor ?? 1) > 1;
  if (tiled) {
    const store = peekCoreDocumentStore();
    const read = store ? await store.getClips([source.clipId]) : null;
    if (!read || !read.ok) return { ok: false, stage: 'read', failure: { error: read && !read.ok ? read.error : 'The project document is not loaded yet.' } };
    notes = read.data[0]?.notes ?? [];
  }
  const call: CoreHostingCall = { pluginId: owner ?? 'app', activeSceneId: dest.id, projectRef: project.id };
  const asked = randomUUID();
  const r = await kit.facade(call, 'track.copyToScene', { sourceTrackId: source.id, destSceneId: dest.id, newSasTrackId: asked }, true);
  if (!r.ok) return { ok: false, stage: 'copy', failure: r };
  const newId = isRecord(r.data) && typeof r.data.trackId === 'string' ? r.data.trackId : asked;
  const now = findCoreScene(kit.docOrThrow().project, dest.id)?.scene ?? dest;
  const copy = now.tracks.find((t) => t.id === newId);
  const others = now.tracks.filter((t) => t.id !== newId);
  const name = coreImportName(now, source.name, newId);
  const busId = kind === 'audio' ? null : busFor(now, owner);
  const intents: Array<{ command: string; params: Record<string, unknown> }> = [
    { command: 'track.move', params: { trackId: newId, sceneId: dest.id, index: others.length, busId } },
    { command: 'track.rename', params: { trackId: newId, name } },
  ];
  const set: Record<string, unknown> = { [IMPORTED_FROM]: source.id };
  if (owner !== null && owner !== kit.ownerOf(source)) set[OWNER] = owner;
  const clear = [META_REGISTRY.track.transitionLayer, META_REGISTRY.track.sourceScene].filter((k) => k in (copy?.meta ?? source.meta));
  for (const k of clear) set[k] = null;
  const meta = metaPatchIntent({ kind: 'track', id: newId }, set);
  if (!meta.ok) return { ok: false, stage: 'place', failure: { error: meta.error, errorCode: 'INVALID_PARAMS' } };
  intents.push(meta.intent);
  // the source's audio, again on the same package blobs (the core's copy carries none, M8)
  source.audioClips.forEach((c, index) => {
    intents.push({
      command: 'audioClip.insert',
      params: {
        trackId: newId,
        index,
        clip: { id: randomUUID(), source: c.source, rate: c.rate, startFrames: c.startFrames, offsetFrames: c.offsetFrames, lengthFrames: c.lengthFrames, gainDb: c.gainDb, ...(c.meta && Object.keys(c.meta).length > 0 ? { meta: c.meta } : {}) },
      },
    });
  });
  const factor = tiled ? Math.floor(gate.tileFactor ?? 1) : 1;
  if (tiled && notes.length > 0 && copy) {
    const span = sceneTicks(sourceScene);
    const capacity = sceneTicks(dest);
    const add: CoreNote[] = [];
    for (let k = 1; k < factor; k++) {
      for (const n of notes) {
        const start = n.start + k * span;
        if (start < capacity) add.push({ ...n, start });
      }
    }
    if (add.length > 0) intents.push({ command: 'clip.editNotes', params: { clipId: copy.clipId, remove: [], add: add.sort(noteOrder) } });
  }
  const m = await submitCoreIntents(intents);
  if (!m.ok) {
    await takeOut(newId, m);
    return { ok: false, stage: 'place', failure: m };
  }
  if (!m.data.caughtUp) await kit.resyncStore();
  return { ok: true, trackId: newId, name, tiled, tileFactor: factor, kind, busId };
}
