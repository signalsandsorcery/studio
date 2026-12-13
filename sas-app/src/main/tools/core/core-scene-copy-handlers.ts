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

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { coreScenes, findCoreScene, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { awaitCoreSeq, coreWriteOptions, submitCoreIntents } from '../../services/core-write-context';
import { inCoreWriteLane } from '../../services/core-intent-inflight';
import { coreWriteFailure, type CoreWriteFailure, type CoreWriteResult } from '../../services/core-intents';
import { coreFailureResult } from '../lib/core-tool-result';
import { findSceneBySelector, findTrackBySelector } from '../lib/prerequisites';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The engine seam: the core's legacy façade methods (`scene.duplicate`), as the plugin hosting's calls go. */
export interface SceneCopyEngine {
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
  const maybe = !r.ok && (r.errorCode === 'RPC_TIMEOUT' || r.errorCode === 'UNCERTAIN');
  if (r.ok || maybe) {
    const caught = r.ok ? await awaitCoreSeq(before + 1) : false;
    if (!caught) await peekCoreDocumentStore()?.resync().catch((): undefined => undefined);
  }
  return r;
}

// ---------------------------------------------------------------------------------------------------------------
// scene_duplicate
// ---------------------------------------------------------------------------------------------------------------

const sceneDuplicate: Handler = async (params) => {
  const action = 'scene_duplicate';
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
  const r = await duplicateCall({ sourceSceneId: source.id, newName, targetDeckId: deck.deckId, index: deck.userScenes.length });
  if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure, 'scene');
  const newSceneId = typeof r.data.sceneId === 'string' ? r.data.sceneId : '';
  if (!newSceneId) {
    return { success: false, action, message: `scene.duplicate answered ${JSON.stringify(r.data).slice(0, 200)}`, error: 'engine_error', remediation: mkRemediation('engine_unreachable', { retryable: false }) };
  }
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
