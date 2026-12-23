/**
 * S-649 (sas-engine-core ADR 0006 amendment D34, `0006-s649-scene-dup-move-row-order-amendment.md`): two scene tools on
 * a project of the engine core, each as ONE write (one undo step, in the call's D26 group):
 *   - `scene_duplicate`: the core's `scene.duplicate {sourceSceneId, newName: "<name> (copy)", targetDeckId, index}`, a
 *     faithful copy with fresh ids landing LAST among the deck's user scenes (Q2, as v1 appended by DB position). The
 *     core copies the meta (a derived lane's `app.sasLaneDerived` with it), the chords, key, kind and the panels' scene
 *     data (a row order remapped to the copy's tracks), and drops the deck-clone keys;
 *   - `scene_move_track`: one native `track.move {trackId, sceneId, index: <target's track count>, busId: null}` (Q4:
 *     last in the target scene, out of its bus). A track an arrangement layer references is refused by the core
 *     (`TRACK_IN_USE`, D34(f)): nothing moves, and the reply says why.
 * No handler here reads or writes the music DB or calls the legacy engine (D-452).
 */

import { nameCorePanelEdit } from '../../services/core-step-labels';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { buildAudioSceneCopy } from '../../services/core-audio-scene-copy';
import { copyAudioIntents } from '../../services/core-copy-audio';
import { noteSceneCopy } from '../../services/scene-after-undo';
import { coreOperationBindingKey } from '../../services/core-operation-guard';
import { corePanelDataPort } from '../../services/core-panel-data-port';
import { captureSceneContractForCopy } from '../../services/core-scene-contract-service';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { coreScenes, findCoreScene, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { awaitCoreSeq, coreWriteOptions, resyncIfUncertain, submitCoreIntents } from '../../services/core-write-context';
import { inCoreWriteLane } from '../../services/core-intent-inflight';
import { coreWriteFailure, type CoreWriteFailure, type CoreWriteResult } from '../../services/core-intents';
import { coreFailureResult } from '../lib/core-tool-result';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The engine seam: the core's legacy façade methods (`scene.duplicate`), as the plugin hosting's calls go. */
export interface SceneCopyEngine {
  coreProjectSnapshot?(): Promise<BridgeResult<unknown>>;
  coreProjectClips?(ids: string[]): Promise<BridgeResult<unknown>>;
  coreHostingCall(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
}

let engineOverride: (() => Promise<SceneCopyEngine>) | null = null;

/** Tests: the fake core that answers `scene.duplicate`. */
export function _setSceneCopyEngineForTests(f: (() => Promise<SceneCopyEngine>) | null): void {
  engineOverride = f;
}

async function engine(): Promise<SceneCopyEngine> {
  if (engineOverride) return engineOverride();
  const { getSharedEngine } = await import('../../../audio-engine/engine-client');
  return getSharedEngine();
}

const DECK_CLONE_MARK = 'app.sasDeckClone';

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function docOrFail(action: string): { doc: CoreDocument } | { fail: OperationResult } {
  const a = activeCoreDocument();
  if (!a) return { fail: { success: false, action, message: 'The project document is not loaded yet.', error: 'not_loaded', remediation: mkRemediation('engine_unreachable', { retryable: true }) } };
  return { doc: a.doc };
}

/** The scene's deck and its user scenes (a deck's clones, at its front, are not counted: D-378 user space). */
function deckOf(doc: CoreDocument, sceneId: string): { deckId: string; userScenes: CoreScene[] } | null {
  for (const d of doc.project.decks) {
    if (d.scenes.some((s) => s.id === sceneId)) return { deckId: d.id, userScenes: d.scenes.filter((s) => !(DECK_CLONE_MARK in s.meta)) };
  }
  return null;
}

/** The loop-a active scene (the one v1 duplicates when no scene is named), else the first. */
function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/** `scene.duplicate` in the write lane, as the call's actor and group; the store is waited on for the copy's seq. */
async function duplicateCall(params: Record<string, unknown>): Promise<CoreWriteResult<Record<string, unknown>>> {
  const e = await engine();
  const o = coreWriteOptions();
  let before = 0;
  const r = await inCoreWriteLane<Record<string, unknown>>(async () => {
    const store = peekCoreDocumentStore();
    before = Math.max(store?.getDocument()?.seq ?? 0, store?.getSeenSeq() ?? 0);
    const res = await e.coreHostingCall('scene.duplicate', { ...params, actor: o.actor, ...(o.group !== undefined ? { group: o.group } : {}) });
    if (!res.ok) return coreWriteFailure<Record<string, unknown>>(res);
    return { ok: true, data: isRecord(res.data) ? res.data : {} };
  });
  if (!r.ok) {
    await resyncIfUncertain(r);
    return r;
  }
  if (await awaitCoreSeq(before + 1)) nameCorePanelEdit(before + 1, 'scene.duplicate');
  else await peekCoreDocumentStore()?.resync().catch((): undefined => undefined);
  return r;
}

// ---------------------------------------------------------------------------------------------------------------
// scene_duplicate
// ---------------------------------------------------------------------------------------------------------------

/** Publication is separate from acknowledgement. Check the actual projection before
 * announcing a newly created scene. A missing or different result must never cause a resend. */
function visibleMixedCopy(held: CoreDocument, deckId: string, expected: Record<string, unknown>): boolean {
  if (typeof expected.id !== 'string' || !Array.isArray(expected.tracks)) return false;
  const place = findCoreScene(held.project, expected.id);
  if (!place || place.deckId !== deckId || place.scene.tracks.length !== expected.tracks.length) return false;
  const tracks = new Map(place.scene.tracks.map(t => [t.id, t]));
  return expected.tracks.every((track: unknown) => {
    if (!isRecord(track) || typeof track.id !== 'string' || !Array.isArray(track.audioClips)) return false;
    const found = tracks.get(track.id);
    if (!found || found.clipId !== track.clipId || found.audioClips.length !== track.audioClips.length) return false;
    const clips = new Map(found.audioClips.map(c => [c.id, c]));
    return track.audioClips.every((c: unknown) => {
      if (!isRecord(c) || typeof c.id !== 'string') return false;
      const clip = clips.get(c.id);
      return !!clip && clip.source === c.source && clip.rate === c.rate && clip.startFrames === c.startFrames &&
        clip.offsetFrames === c.offsetFrames && clip.lengthFrames === c.lengthFrames && clip.gainDb === c.gainDb;
    });
  });
}

/** Ordinary audio must be present at the same revision as the duplicate.
 * The compatibility facade omits these clips. Never fall back to it on failure. */
async function insertMixedScene(doc: CoreDocument, scene: CoreScene, deckId: string, index: number, name: string): Promise<CoreWriteResult<Record<string, unknown>>> {
  const fail = (error: string): CoreWriteFailure => ({ ok: false, errorCode: 'INVALID_PARAMS', error, retryable: false });
  const epoch = doc.openEpoch;
  const binding = coreOperationBindingKey();
  const port = corePanelDataPort();
  const ready = port?.captureSceneCopy?.(scene.id, scene.tracks.map(t => t.id));
  const contractReady = captureSceneContractForCopy(scene.id);
  const panelReady = (): boolean => contractReady() && corePanelDataPort() === port && (!port || ready?.() === true);
  if (!panelReady()) return fail('Resolve unsaved panel changes before copying this scene.');
  if (!epoch || doc.stale || doc.readOnly) return fail('The project must be current and writable to copy audio.');
  const e = await engine();
  if (!e.coreProjectSnapshot || !e.coreProjectClips) return fail('The engine cannot read a complete scene with audio.');
  const current = (): boolean => {
    const held = activeCoreDocument()?.doc;
    return panelReady() && binding === coreOperationBindingKey() && held?.openEpoch === epoch && held.project.id === doc.project.id &&
      held.seq === doc.seq && !held.stale && !held.readOnly;
  };
  const changed = 'The song changed while preparing the copy. Try duplicating the scene again.';
  if (!current()) return fail(changed);
  const before = await e.coreProjectSnapshot();
  if (!before.ok || !isRecord(before.data) || before.data.openEpoch !== epoch || before.data.seq !== doc.seq ||
      !isRecord(before.data.project) || before.data.project.id !== doc.project.id || !current()) return fail(changed);
  const clips = await e.coreProjectClips(scene.tracks.map(t => t.clipId));
  if (!clips.ok || !current()) return fail('Could not read current MIDI notes for the scene.');
  const after = await e.coreProjectSnapshot();
  if (!after.ok || !current()) return fail(changed);
  let intent;
  try {
    intent = buildAudioSceneCopy(after.data, clips.data, {
      projectId: doc.project.id, epoch, seq: doc.seq, sourceId: scene.id, deckId, index, name,
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Unable to copy all audio in this scene.');
  }
  const written = await submitCoreIntents([intent], {
    baseSeq: doc.seq, baseEpoch: epoch,
    beforeSingleSubmit: () => { if (!current()) throw new Error(changed); },
  });
  if (!written.ok) return written;
  const inserted = intent.params.scene;
  const held = activeCoreDocument()?.doc;
  if (!isRecord(inserted) || !written.data.changed || written.data.result.sceneId !== inserted.id ||
      written.data.seq !== doc.seq + 1 || (written.data.openEpoch && written.data.openEpoch !== epoch) ||
      !written.data.caughtUp || binding !== coreOperationBindingKey() || held?.openEpoch !== epoch ||
      held.stale || held.project.id !== doc.project.id || held.seq !== written.data.seq || !visibleMixedCopy(held, deckId, inserted)) {
    return { ok: false, errorCode: 'UNCERTAIN', error: 'Scene copy could not be confirmed. Refresh before retrying.', retryable: false };
  }
  return { ok: true, data: written.data.result };
}

/** Whether only Core can copy this scene: panel data, frozen tracks, layers and derived lanes name what must be renewed. */
function needsCoreCopy(scene: CoreScene): boolean {
  return Object.keys(scene.data).length > 0 || scene.tracks.some((t) =>
    Object.keys(t.data).length > 0 || t.altGroupId !== undefined || 'app.freeze' in t.meta || 'app.sasLaneDerived' in t.meta);
}

/**
 * A scene with recordings that only Core can copy: Core's own copy, then the recordings on its tracks, in one undo
 * step (the call's group). Core leaves recordings out of its copy, but not those a frozen track keeps. If they cannot be
 * placed the copy is taken out again.
 */
async function copyThenAudio(source: CoreScene, deckId: string, index: number, newName: string): Promise<CoreWriteResult<Record<string, unknown>>> {
  const ready = corePanelDataPort()?.captureSceneCopy?.(source.id, source.tracks.map((t) => t.id));
  const contractReady = captureSceneContractForCopy(source.id);
  if (!contractReady() || (ready && !ready())) {
    return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Resolve unsaved panel changes before copying this scene.', retryable: false };
  }
  const r = await duplicateCall({ sourceSceneId: source.id, newName, targetDeckId: deckId, index });
  if (!r.ok) return r;
  const sceneId = String(r.data.sceneId ?? '');
  const project = activeCoreDocument()?.doc.project;
  const from = project && findCoreScene(project, source.id)?.scene;
  const copy = project && findCoreScene(project, sceneId)?.scene;
  // Core keeps the order of the tracks.
  const paired = from !== undefined && copy !== undefined && from.tracks.length === copy.tracks.length &&
    from.tracks.every((t, i) => t.role === copy.tracks[i].role && t.chain.length === copy.tracks[i].chain.length);
  const placed = paired
    ? await submitCoreIntents(from.tracks.flatMap((t, i) => copyAudioIntents(t, copy.tracks[i].id)))
    : { ok: false as const, errorCode: 'UNCERTAIN', error: 'Scene copy could not be confirmed. Refresh before retrying.', retryable: false };
  if (placed.ok) {
    if (!placed.data.caughtUp) await peekCoreDocumentStore()?.resync().catch((): undefined => undefined);
    return r;
  }
  await resyncIfUncertain(placed);
  if (copy) {
    const out = await submitCoreIntents([{ command: 'scene.remove', params: { sceneId } }]);
    if (!out.ok) console.warn(`[scene_duplicate] the copy ${sceneId} could not be taken out again: ${out.error}`);
  }
  return placed;
}

const sceneDuplicate: Handler = async (params) => {
  const action = 'scene_duplicate';
  const opening = coreOperationBindingKey();
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const sel = str(params.sceneId);
  let source: CoreScene | null;
  if (sel) {
    const s = await findSceneBySelector(sel, action);
    if (!s.ok) return s.errorResult;
    source = findCoreScene(d.doc.project, s.sceneId)?.scene ?? null;
  } else {
    source = activeScene(d.doc);
  }
  if (!source) {
    return { success: false, action, message: 'No scene specified and no active scene to duplicate', error: 'sceneId param omitted and project has no active scene', remediation: mkRemediation('scene_not_found', { fix: 'Pass sceneId, or call scene_activate first.' }) };
  }
  const deck = deckOf(d.doc, source.id);
  if (!deck) return { success: false, action, message: 'The scene is not in the project', error: 'not_found', remediation: mkRemediation('scene_not_found') };
  const sourceName = source.name;
  const newName = `${sourceName} (copy)`;
  const ordinaryAudio = source.tracks.some(t => t.audioClips.length > 0 && !('app.freeze' in t.meta));
  if (ordinaryAudio && opening !== coreOperationBindingKey()) {
    return coreFailureResult(action, { ok: false, errorCode: 'INVALID_PARAMS', error: 'Song changed during scene selection.', retryable: false }, 'scene');
  }
  const r = ordinaryAudio
    ? await (needsCoreCopy(source) ? copyThenAudio(source, deck.deckId, deck.userScenes.length, newName)
      : insertMixedScene(d.doc, source, deck.deckId, deck.userScenes.length, newName))
    : await duplicateCall({ sourceSceneId: source.id, newName, targetDeckId: deck.deckId, index: deck.userScenes.length });
  if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure, 'scene');
  if (ordinaryAudio && (opening !== coreOperationBindingKey() || activeCoreDocument()?.doc.openEpoch !== d.doc.openEpoch)) {
    return coreFailureResult(action, { ok: false, errorCode: 'UNCERTAIN', error: 'Song changed after copy. Check the original song before retrying.', retryable: false }, 'scene');
  }
  const newSceneId = typeof r.data.sceneId === 'string' ? r.data.sceneId : '';
  if (!newSceneId) {
    return { success: false, action, message: `scene.duplicate answered ${JSON.stringify(r.data).slice(0, 200)}`, error: 'engine_error', remediation: mkRemediation('engine_unreachable', { retryable: false }) };
  }
  noteSceneCopy(newSceneId, source.id);
  const copy = findCoreScene(activeCoreDocument()?.doc.project ?? d.doc.project, newSceneId)?.scene;
  const tracksCopied = copy?.tracks.length ?? source.tracks.length;
  const position = deck.userScenes.length;
  return {
    success: true,
    action,
    message: `Duplicated '${sourceName}' → '${newName}' (${tracksCopied} tracks)`,
    changes: {
      sourceSceneName: sourceName,
      displayName: newName,
      position,
      tracksCopied,
      // The core has one track kind (no separate sample and audio track tables).
      sampleTracksCopied: 0,
      audioTracksCopied: 0,
      newSceneId,
      newSceneDbId: newSceneId,
      sourceSceneDbId: source.id,
    },
    events: [makeDomainEvent('scene:created', { sceneId: newSceneId, name: newName })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// scene_move_track
// ---------------------------------------------------------------------------------------------------------------

const sceneMoveTrack: Handler = async (params) => {
  const action = 'scene_move_track';
  const d = docOrFail(action);
  if ('fail' in d) return d.fail;
  const trackSel = str(params.trackId);
  const sceneSel = str(params.targetSceneId);
  if (!trackSel || !sceneSel) {
    return { success: false, action, message: 'trackId and targetSceneId are required', error: 'missing_params', remediation: mkRemediation('validation_failed', { fix: 'Pass trackId="<track>" targetSceneId="<scene>".' }) };
  }
  const t = await findTrackBySelector(trackSel, action);
  if (!t.ok) return t.errorResult;
  const s = await findSceneBySelector(sceneSel, action);
  if (!s.ok) return s.errorResult;
  const place = findCoreTrack(d.doc.project, t.trackId);
  const dest = findCoreScene(d.doc.project, s.sceneId)?.scene;
  if (!place || !dest) return { success: false, action, message: 'The track or the scene is not in the project', error: 'not_found', remediation: mkRemediation('track_not_found') };
  const label = dest.name;
  // Already in the target scene (directly or inside one of its buses): no move (v1's idempotent success).
  if (place.scene.id === dest.id) {
    return { success: true, action, message: 'Track is already in that scene (left in place)', changes: { trackId: place.track.id, newSceneId: dest.id, alreadyInScene: true } };
  }
  const r = await submitCoreIntents(
    [{ command: 'track.move', params: { trackId: place.track.id, sceneId: dest.id, index: dest.tracks.length, busId: null } }],
    { baseSeq: d.doc.seq, baseEpoch: d.doc.openEpoch }
  );
  if (!r.ok) {
    const f = r as CoreWriteFailure;
    const out = coreFailureResult(action, f, 'track');
    // NIT 1 (red team on 9f58bdfa): the {baseSeq, baseEpoch} pin keeps the move's "at the end" index true; when the
    // document moved on under it (SEQ_CONFLICT / SEQ_MISMATCH, or another open's seq: ENGINE_BUSY baseSeqOfAnotherOpen)
    // nothing moved, and the same call is right to make again
    const pinWhy = (f.details as { why?: unknown } | undefined)?.why;
    if (f.errorCode === 'SEQ_CONFLICT' || f.errorCode === 'SEQ_MISMATCH' || (f.errorCode === 'ENGINE_BUSY' && pinWhy === 'baseSeqOfAnotherOpen')) {
      const reason = `'${place.track.name}' was not moved: the project changed while the move was being made; try again.`;
      return {
        ...out,
        message: reason,
        remediation: mkRemediation('concurrent_mutation_rejected', { reason, fix: 'Run the same scene_move_track again.', retryable: true }),
      };
    }
    if (f.errorCode === 'TRACK_IN_USE') {
      // D34(f): the arrangement plays this track in a variant of its scene; moving it would misroute that layer.
      return {
        ...out,
        message: `'${place.track.name}' was not moved: an arrangement plays it in a variant of '${place.scene.name}', so it stays in that scene. Take it out of the arrangement first, then move it.`,
      };
    }
    return out;
  }
  return {
    success: true,
    action,
    message: `Moved '${place.track.name}' to scene '${label}'`,
    changes: { trackId: place.track.id, newSceneId: dest.id, fromSceneId: place.scene.id, coreSeq: r.data.seq },
  };
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SCENE_COPY_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  scene_duplicate: sceneDuplicate,
  scene_move_track: sceneMoveTrack,
};
