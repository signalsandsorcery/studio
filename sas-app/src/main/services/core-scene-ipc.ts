/**
 * S-496 (L5 slice S6, doc 12 §4 "Writes outside the registry"): the renderer's scene musical-context writes on a
 * project of the engine core. `project-binding:save-scene-chord-progression` and `project-binding:save-scene-genre`
 * (handlers/project-binding.ts) fork here when a core project is open; the legacy bodies never run there, so nothing
 * reaches the music DB.
 *
 *   - chords + key: `scene.setKey` and `scene.setChords` in ONE batch (one undo step), converted from the app's
 *     stored shape (core-chords.ts); values the core already holds are not resent (no empty undo step);
 *   - genre: `meta.patch {app.genre}` on the scene (`null` / `''` removes it).
 * Replies keep the legacy `{success, error?}` shape, plus `dropped` (legacy chord entries the core cannot hold) and
 * `coreSeq`.
 */

import { shortId, traceSceneSwitchDecision } from '../../audio-engine/scene-switch-trace';
import { assertCoreOperationCurrent } from './core-operation-guard';
import { activeCoreDocument } from './core-document-runtime';
import { playbackOwnerId } from './core-project-state';
import { findCoreScene, coreScenes, type CoreDocument, type CoreScene } from './core-document';
import { chordIntents, coreChordsFromLegacy, type LegacyProgression } from './core-chords';
import { metaPatchIntent, metaPatchIsNoop } from './core-meta';
import { runInPageUndoStep, submitCoreIntents } from './core-write-context';
import { newPageUndoStep } from '../../shared/utils/page-undo-step';
import type { CoreIntent } from './core-intents';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { bpmLockMessage, type BpmLockStatus } from '../../music-engine/services/bpm-locking-service';
import { ALLOWED_TIME_SIGNATURES, isAllowedTimeSignature, tryParseTimeSignature } from '../../shared/utils/time-signature';

export interface CoreSceneIpcResult {
  success: boolean;
  error?: string;
  errorCode?: string;
  sceneId?: string;
  dropped?: string[];
  coreSeq?: number;
  unchanged?: boolean;
}

function sceneFor(doc: CoreDocument, sceneId: string | undefined): CoreScene | null {
  if (sceneId) return findCoreScene(doc.project, sceneId)?.scene ?? null;
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/**
 * `project-binding:save-scene-chord-progression` on a core project. With `genre` (the contract description's write,
 * #683 row 76) the genre goes in the SAME batch as the key and chords: one undo step, all or nothing, so a scene is
 * never left with a description's key and without its genre.
 */
export async function coreSaveSceneChordProgression(params: { sceneId?: string; chordProgression: LegacyProgression; genre?: string | null }): Promise<CoreSceneIpcResult> {
  const held = activeCoreDocument();
  if (!held) return { success: false, errorCode: 'project_not_loaded', error: 'The project document is not loaded yet.' };
  const scene = sceneFor(held.doc, params.sceneId);
  if (!scene) return { success: false, errorCode: 'scene_not_found', error: `Scene not found: ${params.sceneId ?? '(active scene)'}` };
  const prog = params.chordProgression;
  const conv = coreChordsFromLegacy(
    { key: prog.key, chords: prog.chords ?? [], locked: prog.locked ?? scene.chords.locked, seed: prog.seed === undefined ? scene.chords.seed : prog.seed },
    scene
  );
  if (!conv.ok) return { success: false, errorCode: 'INVALID_PARAMS', error: `${conv.error} (${conv.pointer})`, sceneId: scene.id };
  const intents: CoreIntent[] = [...chordIntents(scene.id, scene, { chords: conv.chords, key: conv.key })];
  if (params.genre !== undefined) {
    const m = metaPatchIntent({ kind: 'scene', id: scene.id }, { 'app.genre': params.genre === '' ? null : params.genre });
    if (!m.ok) return { success: false, errorCode: 'INVALID_PARAMS', error: m.error, sceneId: scene.id };
    if (!metaPatchIsNoop(scene.meta, m.patch)) intents.push(m.intent);
  }
  if (intents.length === 0) return { success: true, sceneId: scene.id, unchanged: true, ...(conv.dropped.length ? { dropped: conv.dropped } : {}) };
  const r = await submitCoreIntents(intents);
  if (!r.ok) return { success: false, errorCode: r.errorCode, error: r.error, sceneId: scene.id };
  return { success: true, sceneId: scene.id, coreSeq: r.data.seq, ...(conv.dropped.length ? { dropped: conv.dropped } : {}) };
}

/** `project-binding:save-scene-genre` on a core project. */
export async function coreSaveSceneGenre(sceneId: string, genre: string | null): Promise<CoreSceneIpcResult> {
  const held = activeCoreDocument();
  if (!held) return { success: false, errorCode: 'project_not_loaded', error: 'The project document is not loaded yet.' };
  const scene = findCoreScene(held.doc.project, sceneId)?.scene;
  if (!scene) return { success: false, errorCode: 'scene_not_found', error: `Scene not found: ${sceneId}` };
  const m = metaPatchIntent({ kind: 'scene', id: scene.id }, { 'app.genre': genre === '' ? null : genre });
  if (!m.ok) return { success: false, errorCode: 'INVALID_PARAMS', error: m.error, sceneId: scene.id };
  if (metaPatchIsNoop(scene.meta, m.patch)) return { success: true, sceneId: scene.id, unchanged: true };
  const r = await submitCoreIntents([m.intent]);
  if (!r.ok) return { success: false, errorCode: r.errorCode, error: r.error, sceneId: scene.id };
  return { success: true, sceneId: scene.id, coreSeq: r.data.seq };
}

// ---------------------------------------------------------------------------------------------------------------
// Trial 1 round 2 (Steve, 2026-11-12: "looks like I cannot set the bars?"): `scene:setBars` and
// `scene:setTimeSignature` ran the music-DB bodies (scene-service.ts), which answer "No active project" on a core
// project (no legacy project is current there). On a core project they run the core handlers of `scene_set_bars` /
// `scene_set_time_signature` (`scene.setLength` / `scene.setMeter`; the core clears the scene's chords on either
// change, as the legacy bodies do), inside the IPC's own user intent, like the chord and genre forks above. The IPC
// emits the domain event, as its legacy body does.
// ---------------------------------------------------------------------------------------------------------------

export type ExecuteTool = (name: string, params: Record<string, unknown>) => Promise<OperationResult>;

export async function coreHandlerExecute(name: string, params: Record<string, unknown>): Promise<OperationResult> {
  const { CORE_TOOL_HANDLERS } = await import('../tools/core/core-tool-handlers');
  const handler = CORE_TOOL_HANDLERS[name];
  if (!handler) return { success: false, action: name, message: `${name} has no core handler`, error: 'unsupported_in_core_project' };
  // Red team (AMEND 1): the core-routed mark, as ToolRegistry.execute sets it, so the handler's scene resolver may read
  // the core document (resolver-source.ts coreResolverRefusal refuses every unmarked caller).
  const { runCoreRouted } = await import('./core-routed-call');
  assertCoreOperationCurrent();
  // One press on the page is one Undo, also when the handler writes more than once; inside a call that call's step stays.
  return runInPageUndoStep(newPageUndoStep(), () => runCoreRouted(name, () => handler(params)));
}

function failureOf(r: OperationResult): { success: false; error: string } {
  return { success: false, error: r.message || r.error || 'The new engine refused the change' };
}

/** The scene's chords in the held document now (for `chordProgressionCleared`: true only when there were some). */
function heldChordsOf(sceneId: string): { had: boolean; bars?: number; meter?: { num: number; den: number } } {
  const held = activeCoreDocument();
  const scene = held ? findCoreScene(held.doc.project, sceneId)?.scene : undefined;
  if (!scene) return { had: false };
  return { had: scene.chords.segments.length > 0, bars: scene.lengthBars, meter: scene.meter };
}

/** `scene:setBars` on a core project (the legacy reply shape: `{success, bars, chordProgressionCleared}`). */
export async function coreSetSceneBars(
  sceneId: string,
  bars: number,
  execute: ExecuteTool = coreHandlerExecute
): Promise<{ success: boolean; bars?: number; chordProgressionCleared?: boolean; error?: string; reason?: string }> {
  if (![2, 4, 8, 16].includes(bars)) return { success: false, error: `Bars must be 2, 4, 8 or 16, got ${String(bars)}`, reason: 'invalid_bars' };
  const before = heldChordsOf(sceneId);
  const r = await execute('scene_set_bars', { sceneId, barLength: bars });
  if (!r.success) return failureOf(r);
  const previous = typeof r.changes?.previous === 'number' ? r.changes.previous : before.bars;
  return { success: true, bars, chordProgressionCleared: before.had && previous !== undefined && previous !== bars };
}

/** `scene:setTimeSignature` on a core project (the legacy reply shape and the legacy allowed list). */
export async function coreSetSceneTimeSignature(
  sceneId: string,
  timeSignature: string,
  execute: ExecuteTool = coreHandlerExecute
): Promise<{ success: boolean; timeSignature?: string; chordProgressionCleared?: boolean; error?: string; reason?: string }> {
  if (!isAllowedTimeSignature(timeSignature)) {
    return { success: false, error: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')}`, reason: 'unsupported_time_signature' };
  }
  const before = heldChordsOf(sceneId);
  const r = await execute('scene_set_time_signature', { sceneId, timeSignature });
  if (!r.success) return failureOf(r);
  const ts = typeof r.changes?.timeSignature === 'string' ? r.changes.timeSignature : timeSignature;
  const next = tryParseTimeSignature(ts);
  const changed = before.meter !== undefined && next !== null && (before.meter.num !== next.num || before.meter.den !== next.den);
  return { success: true, timeSignature: ts, chordProgressionCleared: before.had && changed };
}

// ---------------------------------------------------------------------------------------------------------------
// Trial 1 round 4 (Steve, 2026-11-13: "I wasn't even able to generate a contract"): after contract-prompt:generate the
// renderer applies the contract through IPCs that were refused or ran music-DB bodies on a core project. The tempo
// refusal threw in the renderer (handleTempoChange: "Tempo Save Failed"), which aborted the apply BEFORE the chords
// were saved. Each now has its core path:
//   - tempo: `project.setTempo` (the core handler of dsl_set_tempo);
//   - the scene's display name: `scene.rename` (scene_rename's core handler);
//   - the extraction audit: the scene's `meta['app.extracted']` (D23's registry, core-meta.ts);
//   - the contract prompt text and the generation status: no home on a core project yet (prompts are entity data
//     by D27, runtime status is never carried): answered `{success: true, stored: false}`, logged, never the DB.
// ---------------------------------------------------------------------------------------------------------------

/**
 * The legacy BPM lock (bpm-locking-service.ts) on a core project's held document: locked once it holds 2+ scenes
 * (the legacy count is every loop_sections row, transitions included) or any transition. Null with no document.
 */
export function coreBpmLockStatus(doc: CoreDocument | null = activeCoreDocument()?.doc ?? null): BpmLockStatus | null {
  if (!doc) return null;
  const all = coreScenes(doc.project);
  const sceneCount = all.length;
  const transitionCount = all.filter((p) => p.scene.kind.type === 'transition').length;
  return { isLocked: sceneCount > 1 || transitionCount > 0, currentBpm: doc.project.tempo, sceneCount, transitionCount };
}

/** `project-binding:save-tempo` and `deck:setGlobalBPM` on a core project: the legacy lock, then one `project.setTempo`. */
export async function coreSaveTempo(
  bpm: number,
  execute: ExecuteTool = coreHandlerExecute,
  doc: CoreDocument | null = activeCoreDocument()?.doc ?? null
): Promise<{ success: boolean; error?: string; tempo?: number; bpmLocked?: true; lockStatus?: BpmLockStatus }> {
  const lock = coreBpmLockStatus(doc);
  if (lock?.isLocked) {
    // The legacy locked reply: the renderer warns ("BPM Locked") and keeps the tempo, without aborting the apply.
    const error = bpmLockMessage(lock);
    console.log(`[CoreProject] tempo ${bpm} refused: ${error}`);
    return { success: false, error, bpmLocked: true, lockStatus: lock };
  }
  const r = await execute('dsl_set_tempo', { bpm });
  if (!r.success) return failureOf(r);
  return { success: true, tempo: bpm };
}

/** `loop-project:update-scene-display-name` on a core project: `scene.rename` (null puts the scene's default name). */
export async function coreRenameScene(
  sceneId: string,
  displayName: string | null,
  execute: ExecuteTool = coreHandlerExecute
): Promise<{ success: boolean; displayName?: string; error?: string }> {
  const held = activeCoreDocument();
  const place = held ? coreScenes(held.doc.project).find((p) => p.scene.id === sceneId) : undefined;
  if (!place) return { success: false, error: `Scene not found: ${sceneId}` };
  const name = displayName && displayName.trim() !== '' ? displayName.trim() : `Scene ${place.position + 1}`;
  if (name === place.scene.name) return { success: true, displayName: name };
  const r = await execute('scene_rename', { sceneId, newName: name });
  return r.success ? { success: true, displayName: name } : failureOf(r);
}

/** `project-binding:save-scene-extraction-audit` on a core project: the scene's `meta['app.extracted']`. */
export async function coreSaveSceneExtractionAudit(sceneId: string, extracted: Record<string, unknown> | null): Promise<CoreSceneIpcResult> {
  const held = activeCoreDocument();
  if (!held) return { success: false, errorCode: 'project_not_loaded', error: 'The project document is not loaded yet.' };
  const scene = findCoreScene(held.doc.project, sceneId)?.scene;
  if (!scene) return { success: false, errorCode: 'scene_not_found', error: `Scene not found: ${sceneId}` };
  const m = metaPatchIntent({ kind: 'scene', id: scene.id }, { 'app.extracted': extracted });
  if (!m.ok) return { success: false, errorCode: 'INVALID_PARAMS', error: m.error, sceneId: scene.id };
  if (metaPatchIsNoop(scene.meta, m.patch)) return { success: true, sceneId: scene.id, unchanged: true };
  const r = await submitCoreIntents([m.intent]);
  if (!r.ok) return { success: false, errorCode: r.errorCode, error: r.error, sceneId: scene.id };
  return { success: true, sceneId: scene.id, coreSeq: r.data.seq };
}

/** What a core project answers for app values that have no home in its document yet (logged, never the DB). */
export function coreNotStored(what: string, sceneId: string): { success: true; stored: false; message: string } {
  const message = `${what} is not kept on projects made with the new engine yet`;
  console.log(`[CoreProject] ${message} (scene ${sceneId}; nothing written)`);
  return { success: true, stored: false, message };
}

// ---------------------------------------------------------------------------------------------------------------
// S-658 (D-499: one implementation): the Scenes list's create / delete / duplicate / select on a core project. Each
// runs the core handler of its agent-tool twin (scene_create, scene_delete, scene_duplicate, scene_activate) and
// answers in the legacy IPC's reply shape, so LoopWorkstation's flows work unchanged. The music DB is never touched.
// ---------------------------------------------------------------------------------------------------------------

/** `project-binding:create-scene` on a core project (legacy reply: the new scene row, `id` first). */
export async function coreCreateScene(
  name: string,
  color?: string,
  execute: ExecuteTool = coreHandlerExecute
): Promise<{ success: true; id: string; name: string; display_name: string; displayName: string } | { success: false; error: string }> {
  const held = activeCoreDocument();
  if (!held) return { success: false, error: 'The project document is not loaded yet.' };
  // The renderer passes '' for "the default name": a core scene always has a name (core-scene-ipc's coreRenameScene
  // uses the same default, `Scene <position>`).
  const given = typeof name === 'string' ? name.trim() : '';
  const finalName = given || `Scene ${coreScenes(held.doc.project).length + 1}`;
  const r = await execute('scene_create', { name: finalName, ...(typeof color === 'string' && color ? { color } : {}) });
  if (!r.success) return failureOf(r);
  const id = typeof r.changes?.sceneId === 'string' ? r.changes.sceneId : '';
  if (!id) return { success: false, error: 'The new engine did not name the scene it created' };
  return { success: true, id, name: finalName, display_name: finalName, displayName: finalName };
}

/** Loop-a's active scene in the held document, after a re-read (scene changes move it without a seq of their own). */
async function activeSceneAfterResync(): Promise<string | null> {
  const { peekCoreDocumentStore } = await import('./core-document-runtime');
  assertCoreOperationCurrent();
  const store = peekCoreDocumentStore();
  if (store?.getDocument()) {
    try {
      await store.resync();
    } catch (err: unknown) {
      console.warn(`[CoreProject] re-read after a scene change failed (the store catches up on its own): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  assertCoreOperationCurrent();
  return activeCoreDocument()?.doc.session.decks['loop-a'].activeSceneId ?? null;
}

/** `project-binding:delete-scene` on a core project (legacy reply: `{success, newActiveSceneId}`; the last scene stays). */
export async function coreDeleteScene(
  sceneId: string,
  execute: ExecuteTool = coreHandlerExecute
): Promise<{ success: true; newActiveSceneId: string | null } | { success: false; error: string }> {
  const held = activeCoreDocument();
  if (!held) return { success: false, error: 'The project document is not loaded yet.' };
  if (!findCoreScene(held.doc.project, sceneId)) return { success: false, error: `Scene not found: ${sceneId}` };
  // The legacy last-scene guard (project-binding-service deleteScene): a project always keeps one scene.
  if (coreScenes(held.doc.project).length <= 1) return { success: false, error: 'Failed to delete scene' };
  const r = await execute('scene_delete', { sceneId });
  if (!r.success) return failureOf(r);
  return { success: true, newActiveSceneId: await activeSceneAfterResync() };
}

/** `project-binding:duplicate-scene` on a core project (legacy reply: `{success, dbScene, engineSceneId, …Copied}`). */
export async function coreDuplicateScene(
  sourceSceneId: string,
  execute: ExecuteTool = coreHandlerExecute
): Promise<
  | {
      success: true;
      dbScene: { id: string; name: string; displayName: string; position: number };
      engineSceneId: string;
      tracksCopied: number;
      sampleTracksCopied: number;
      audioTracksCopied: number;
    }
  | { success: false; error: string }
> {
  const r = await execute('scene_duplicate', { sceneId: sourceSceneId });
  if (!r.success) return failureOf(r);
  const c = r.changes ?? {};
  const id = typeof c.newSceneId === 'string' ? c.newSceneId : '';
  if (!id) return { success: false, error: 'The new engine did not name the scene it made' };
  const displayName = typeof c.displayName === 'string' ? c.displayName : id;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    success: true,
    dbScene: { id, name: displayName, displayName, position: num(c.position) },
    engineSceneId: id,
    tracksCopied: num(c.tracksCopied),
    sampleTracksCopied: num(c.sampleTracksCopied),
    audioTracksCopied: num(c.audioTracksCopied),
  };
}

/** `project-binding:switch-active-scene` on a core project (legacy reply: a boolean): loop-a's active scene. */
export async function coreSwitchActiveScene(
  sceneId: string, execute: ExecuteTool = coreHandlerExecute, playbackOwner?: number,
): Promise<boolean> {
  const ownsSession = (): boolean => {
    if (playbackOwner === undefined) return true;
    const session = activeCoreDocument()?.store.getPlaybackSession();
    return !!session && playbackOwnerId(session) === playbackOwner;
  };
  if (!ownsSession()) return false;
  traceSceneSwitchDecision(`project-binding:switch-active-scene ${shortId(sceneId)}: via the scene_activate tool`);
  const r = await execute('scene_activate', { sceneId, byPage: true, ...(playbackOwner === undefined ? {} : { playbackOwner }) });
  if (!ownsSession()) return false;
  if (!r.success) console.warn(`[CoreProject] switch-active-scene ${sceneId} refused: ${r.message || r.error || 'unknown'}`);
  return r.success;
}
