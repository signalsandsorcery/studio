import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
/**
 * S-485 (L5 slice S3, doc 12 §2.3): the core document in the shapes the app's consumers already read, so they do not
 * change. Pure: every function takes the document (and the open project's state) and returns a plain object.
 *
 *   - `currentProjectDto` → `project-binding:get-current-project` (handlers/project-binding.ts), read by the renderer's
 *     `reloadTracks()` / `reloadChordProgression()` (loop-project-service.ts, loop-project-mixins/scene-chord.ts).
 *   - `coreSceneBars` / `coreSceneTimeSignature` → `scene:getBars` / `scene:getTimeSignature` (ipc-handlers/scene.ts).
 *   - `coreCurrentState` → `gatherCurrentState` (prerequisite-graph.ts): `sas_inspect_project`, `/plan-for-goal`, the
 *     prerequisite chains.
 *
 * Identity on core projects (doc 12 §2.4 "Ids"): the core mints every uuid, so a track's `id`, its `engine_track_id`
 * (`guid`) and its scene's engine id are the same value. Scenes follow the legacy convention that a
 * scene's `name` is its uuid and its `displayName` the user's name (scene-service.ts names the engine folder by the
 * DB uuid), so every reader that matches scenes by `name` keeps working.
 *
 * Not in sas-project/1 yet (doc 12 §2.3 table, C-8 rows; S6): colour, prompts, generation version, genre, contract
 * prompt, audio tracks as their own list. Those read as null / empty here, which is what a fresh legacy project
 * shows, and their UI stays as it is for an empty value.
 *
 * Red team rework (2026-11-05):
 *   - S3: `updated_at` / `updatedAt` are null. The renderer's track merge (loop-project-service.ts `reloadTracks`)
 *     takes the DTO's prompt only when the DTO is newer than memory; a per-read timestamp made every reload newer and
 *     wiped in-memory prompts (the core holds none yet). Null = "no newer value": memory keeps its prompt.
 *   - S4: `readOnly` also reflects the session's read-only state (a `writeFailed` notice).
 *   - S7: no fake chords and no fake key. A scene's progression is the core's: complete → the dense grid; none or
 *     incomplete → `chords: []` (the gaps are named by `chordSegments` and `chordProgressionIncomplete`); no key →
 *     the progression's `key` is null (`keyless: true`) and the project-level `key` is null.
 *     `kind: 'core'` on the project tells the renderer to take the core's progression over its in-memory one.
 *   - S10 (mgmt ruling): deck ownership is kept: each scene carries `deckId`, and the project carries `decks`. The
 *     flat `scenes` list stays for the legacy readers.
 */

import { dbToSlider } from '../../shared/utils/volume-conversion';
import type { StoredChordEntry } from '../../shared/utils/chord-grid';
import type { CoreProjectState } from './core-project-state';
import {
  WHOLE_TICKS,
  coreScenes,
  coreTracks,
  findCoreScene,
  type CoreDocument,
  type CoreScene,
} from './core-document';
import { coreSceneColor, coreTrackRole } from './core-meta';

// ---------------------------------------------------------------------------------------------------------------
// Chords
// ---------------------------------------------------------------------------------------------------------------

/** One chord slot (a meter denominator beat) in ticks: the core's `slot_ticks`. */
export function coreSlotTicks(den: number): number {
  return WHOLE_TICKS / den;
}

export interface CoreChordProgressionDto {
  /** The scene id (a core scene has no separate progression row). */
  id: string;
  /** The scene's key, or null when it has none (round 3 S-D: no sentinel; the renderer's `?.key` guards hold). */
  key: { tonic: string; mode: string } | null;
  keyless: boolean;
  /** The app's dense grid: one entry per slot, `position === index` (shared/utils/chord-grid.ts); `[]` = no chords. */
  chords: StoredChordEntry[];
  barsPerChord: number;
  locked: boolean;
  seed: number | null;
  /** True when segments exist but leave slots uncovered: `chords` is then `[]` and the segments are named below. */
  incomplete: boolean;
  /** The core's segments, in slots (start inclusive, end exclusive). */
  chordSegments: Array<{ startSlot: number; endSlot: number; root: string; quality: string }>;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * A scene's chords for the renderer. Complete (every slot covered) → the dense per-slot grid. No segments → no
 * chords. Segments that leave a slot uncovered → no grid (it has no "no chord" entry), `incomplete` set, and the
 * segments named so the gaps can be shown. The key is the scene's own, or empty: never a default (red team S7).
 */
export function coreChordProgression(scene: CoreScene): { progression: CoreChordProgressionDto; incomplete: boolean } {
  const segments = scene.chords.segments;
  const slot = coreSlotTicks(scene.meter.den);
  const slots = scene.lengthBars * scene.meter.num;
  const bar = slot * scene.meter.num;
  const chordSegments = segments.map((g) => ({ startSlot: g.start / slot, endSlot: g.end / slot, root: g.root, quality: g.quality }));
  const chords: StoredChordEntry[] = [];
  let incomplete = false;
  if (segments.length > 0) {
    let si = 0;
    for (let i = 0; i < slots; i++) {
      const t = i * slot;
      while (si < segments.length && (segments[si]?.end ?? 0) <= t) si++;
      const seg = segments[si];
      if (!seg || seg.start > t) {
        incomplete = true;
        break;
      }
      chords.push({ root: seg.root, quality: seg.quality, position: i });
    }
  }
  let barsPerChord = 0;
  for (const g of segments) {
    const len = g.end - g.start;
    barsPerChord = len % bar === 0 ? gcd(barsPerChord, len / bar) : -1;
    if (barsPerChord < 0) break;
  }
  return {
    progression: {
      id: scene.id,
      key: scene.key ? { tonic: scene.key.tonic, mode: scene.key.mode } : null,
      keyless: scene.key === null,
      chords: incomplete ? [] : chords,
      barsPerChord: barsPerChord > 0 ? barsPerChord : 1,
      locked: scene.chords.locked,
      seed: scene.chords.seed,
      incomplete,
      chordSegments,
    },
    incomplete,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// project-binding:get-current-project
// ---------------------------------------------------------------------------------------------------------------

export interface CoreProjectDtoResponse {
  success: true;
  project: Record<string, unknown>;
}

/** The scene the project-level chord fields describe: loop-a's active scene, else the first scene. */
function focusScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const scenes = coreScenes(doc.project);
  return (active ? scenes.find((s) => s.scene.id === active)?.scene : undefined) ?? scenes[0]?.scene ?? null;
}

/** `project-binding:get-current-project`'s answer for the open core project (the legacy shape, field for field). */
export function currentProjectDto(
  doc: CoreDocument,
  state: Pick<CoreProjectState, 'id' | 'path'> & { readOnly?: boolean },
  promptFor?: (scene: CoreScene) => CoreSceneContractView
): CoreProjectDtoResponse {
  const p = doc.project;
  const tracks = coreTracks(p).map(({ track: t, scene, index }) => ({
    id: t.id,
    name: t.name,
    displayName: t.name,
    display_name: t.name,
    guid: t.id,
    index,
    prompt: null,
    role: coreTrackRole(t) ?? null,
    bindingStatus: 'bound',
    binding_status: 'bound',
    sceneId: scene.id,
    scene_id: scene.id,
    parentFolderGuid: t.busId ?? scene.id,
    parent_folder_guid: t.busId ?? scene.id,
    generationVersion: null,
    generation_version: null,
    // S3: null = "nothing newer than memory" (the core holds no prompt yet; see the header).
    updatedAt: null,
    updated_at: null,
    createdAt: null,
    muted: t.muted,
    soloed: t.soloed,
    volume: dbToSlider(t.levelDb),
    pan: t.pan,
    errorMessage: null,
    errorAt: null,
    // Core-only extras (no legacy reader looks at them).
    levelDb: t.levelDb,
    busId: t.busId,
    clipId: t.clipId,
  }));
  const scenes = coreScenes(p).map(({ scene: s, deckId, position }) => {
    const { progression, incomplete } = coreChordProgression(s);
    const transition = s.kind.type === 'transition' ? s.kind : null;
    const sceneType = transition ? 'transition' : 'scene';
    return {
      id: s.id,
      name: s.id,
      display_name: s.name,
      displayName: s.name,
      position,
      color: coreSceneColor(s),
      // Always an object on a core project (`chords: []` when there are none), so the renderer never substitutes
      // its default progression for a scene the core holds no chords for (S7).
      chord_progression: progression,
      ...(incomplete ? { chordProgressionIncomplete: true } : {}),
      length_bars: s.lengthBars,
      bars: s.lengthBars,
      time_signature: `${s.meter.num}/${s.meter.den}`,
      start_bar: 0,
      engine_folder_id: s.id,
      collapsed: false,
      created_at: null,
      extracted_bpm: null,
      // S-574: the genre has had its home since S6 (the scene's `meta['app.genre']`, core-scene-ipc.ts). Read as null
      // here, every panel's contract gate (`hasContract = (genre || contractPrompt) && chords`) said "Generate a
      // Contract" after any reload of a core project: the prompt text has no home yet, so the genre is what opens it.
      genre: typeof s.meta['app.genre'] === 'string' && s.meta['app.genre'] !== '' ? s.meta['app.genre'] : null,
      contract_prompt: promptFor?.(s).prompt ?? null,
      ...(promptFor ? { coreContract: promptFor(s) } : {}),
      scene_type: sceneType,
      sceneType,
      transition_from_scene_id: transition?.from ?? null,
      transitionFromSceneId: transition?.from ?? null,
      transition_to_scene_id: transition?.to ?? null,
      transitionToSceneId: transition?.to ?? null,
      // Core-only extras.
      deckId,
      levelDb: s.levelDb,
      muted: s.muted,
      key: s.key,
      ...(s.kind.type === 'scene' && s.kind.unknownKind ? { unknownKind: s.kind.unknownKind } : {}),
    };
  });
  const focus = focusScene(doc);
  const focusChords = focus ? coreChordProgression(focus).progression : null;
  // The project-level progression only for a keyed scene: its readers take `key` as present.
  const projectChords = focusChords && focusChords.key && focusChords.chords.length > 0
    ? {
        key: focusChords.key,
        chords: focusChords.chords,
        barsPerChord: focusChords.barsPerChord,
        locked: focusChords.locked,
        seed: focusChords.seed,
      }
    : null;
  return {
    success: true,
    project: {
      id: state.id,
      name: p.name,
      tempo: p.tempo,
      timeSignature: `${p.meter.num}/${p.meter.den}`,
      path: state.path,
      guid: p.id,
      tracks,
      lastSyncAt: new Date(doc.fetchedAt).toISOString(),
      // S7: the active scene's own key, or null (never a key the core does not hold).
      key: focus?.key ? `${focus.key.tonic} ${focus.key.mode}` : null,
      chordProgression: projectChords,
      scenes,
      active_scene_id: doc.session.decks['loop-a'].activeSceneId,
      target_scene_id: doc.session.decks['loop-b'].activeSceneId,
      audioTracks: [],
      // S10: the decks own their scenes (the flat `scenes` list above is for the legacy readers).
      decks: p.decks.map((d) => ({
        id: d.id,
        vcaDb: d.vcaDb,
        sceneIds: d.scenes.map((s) => s.id),
        activeSceneId: d.id === 'loop-a' || d.id === 'loop-b' ? doc.session.decks[d.id].activeSceneId : null,
        muted: d.id === 'loop-a' || d.id === 'loop-b' ? doc.session.decks[d.id].muted : false,
      })),
      // Core-only extras.
      kind: 'core',
      seq: doc.seq,
      committed: doc.committed,
      // S4: the session's read-only state too (a writeFailed notice), not only the snapshot's.
      readOnly: doc.readOnly !== null || doc.mode !== 'readWrite' || state.readOnly === true,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// scene:getBars / scene:getTimeSignature
// ---------------------------------------------------------------------------------------------------------------

const SCENE_NOT_FOUND = 'Scene not found in current project';

export function coreSceneBars(doc: CoreDocument, sceneId: string): { success: boolean; bars?: number; error?: string } {
  const s = findCoreScene(doc.project, sceneId);
  return s ? { success: true, bars: s.scene.lengthBars } : { success: false, error: SCENE_NOT_FOUND };
}

export function coreSceneTimeSignature(doc: CoreDocument, sceneId: string): { success: boolean; timeSignature?: string; error?: string } {
  const s = findCoreScene(doc.project, sceneId);
  return s ? { success: true, timeSignature: `${s.scene.meter.num}/${s.scene.meter.den}` } : { success: false, error: SCENE_NOT_FOUND };
}

// ---------------------------------------------------------------------------------------------------------------
// gatherCurrentState
// ---------------------------------------------------------------------------------------------------------------

export interface CoreStateView {
  boundProject: { id: string; name: string; activeSceneId: string | null };
  scenes: Array<{ id: string; name: string }>;
  tracks: Array<{ id: string; name: string; sceneId: string; role?: string; muted: boolean; solo: boolean }>;
  trackPluginCounts: Record<string, number>;
  decks: Record<string, { hasClip: boolean; clipKind?: 'scene' | 'transition' }>;
}

/**
 * The state the prerequisite chains read (prerequisite-graph.ts `CurrentState`), from the document. Scene `name` is
 * the uuid, as the legacy engine list reports it; a track's `role` is included (the core holds it).
 */
export function coreCurrentState(doc: CoreDocument, state: Pick<CoreProjectState, 'id' | 'name'>): CoreStateView {
  const p = doc.project;
  const scenes = coreScenes(p);
  const decks: CoreStateView['decks'] = {};
  for (const d of ['loop-a', 'loop-b'] as const) {
    const active = doc.session.decks[d].activeSceneId;
    const s = active ? scenes.find((x) => x.scene.id === active)?.scene : undefined;
    decks[d] = s ? { hasClip: true, clipKind: s.kind.type === 'transition' ? 'transition' : 'scene' } : { hasClip: false };
  }
  const trackPluginCounts: Record<string, number> = {};
  for (const { track } of coreTracks(p)) trackPluginCounts[track.id] = track.chain.length;
  return {
    boundProject: { id: state.id, name: state.name, activeSceneId: doc.session.decks['loop-a'].activeSceneId },
    scenes: scenes.map(({ scene }) => ({ id: scene.id, name: scene.id })),
    tracks: coreTracks(p).map(({ track: t, scene }) => ({
      id: t.id,
      name: t.name,
      sceneId: scene.id,
      ...(coreTrackRole(t) ? { role: coreTrackRole(t) as string } : {}),
      muted: t.muted,
      solo: t.soloed,
    })),
    trackPluginCounts,
    decks,
  };
}

/** The musical context `sas_inspect_project` shows, for the scene the project-level fields describe. */
export function coreMusicalContext(doc: CoreDocument): Record<string, unknown> {
  const focus = focusScene(doc);
  if (!focus) {
    return { key: null, bpm: doc.project.tempo, chord_progression: null, tempo: doc.project.tempo, timeSignature: `${doc.project.meter.num}/${doc.project.meter.den}` };
  }
  const { progression } = coreChordProgression(focus);
  return {
    // The legacy keys first (inspect-tools.ts readMusicalContext: {key, bpm, chord_progression "Am - F - C - G"}).
    key: focus.key ? `${focus.key.tonic} ${focus.key.mode}` : null,
    bpm: doc.project.tempo,
    chord_progression: focus.chords.segments.length > 0 ? focus.chords.segments.map((g) => `${g.root}${g.quality}`).join(' - ') : null,
    sceneId: focus.id,
    sceneName: focus.name,
    tempo: doc.project.tempo,
    timeSignature: `${focus.meter.num}/${focus.meter.den}`,
    bars: focus.lengthBars,
    chords: focus.chords.segments.map((s) => ({
      chord: `${s.root}:${s.quality}`,
      startSlot: s.start / coreSlotTicks(focus.meter.den),
      endSlot: s.end / coreSlotTicks(focus.meter.den),
    })),
    barsPerChord: progression.chords.length > 0 ? progression.barsPerChord : null,
    locked: focus.chords.locked,
  };
}
