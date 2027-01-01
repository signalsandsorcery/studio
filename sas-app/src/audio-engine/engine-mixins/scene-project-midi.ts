import type {
  BridgeResult,
  SceneInfo,
  ProjectInfo,
  ProjectSaveResult,
  ProjectLoadResult,
  DormantTrackRequest,
} from '../bridge-interface';
import type { EngineClientCore, CoreCheckpointPeerLease } from '../engine-client-core';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** S-651: `scene.setLoopRange`'s reply (nulls when cleared; a range over the whole scene is cleared). */
export interface CoreSceneLoopReply {
  success: boolean;
  sceneId: string;
  startBar: number | null;
  endBar: number | null;
  sceneBars: number;
}

/**
 * S-733 (sas-engine-core ADR 0003 amendment S-674 §9 / §14, l2-package 47ec4151): `altGroups.getState`'s reply, one
 * scene's alt groups on the core's live rotation. `units` is the pool (the heard-eligible orders, ascending);
 * `current` the order now sounding (null for a pool of one or none); `held` why the rotor does not advance: deck A's
 * schedule holds it (`loopRange`, `solo`) or the group is pinned (`pin`), null when it rotates or has no rotor.
 */
export interface CoreAltGroupsState {
  sceneId: string;
  groups: CoreAltGroupState[];
}

export interface CoreAltGroupState {
  groupId: string;
  units: number[];
  current: number | null;
  pinned: boolean;
  held: 'loopRange' | 'solo' | 'pin' | null;
  members: Array<{ trackId: string; order: number; eligible: boolean }>;
  /**
   * S-726 (Q5, additive; l2-package 6a8b044d): the order a render bakes (null for a group of one member) and the
   * members a render leaves out (`sas_compile::alt::bake_exclusions`, v1's rule: groups of 2+ members, track mute only).
   * Absent from a core before S-726 (it renders every take).
   */
  bakeOrder?: number | null;
  bakeExcluded?: string[];
}

/** S-733: `altGroups.setPinned`'s reply. */
export interface CoreAltSetPinnedReply {
  success: boolean;
  sceneId: string;
  groupId: string;
  pinned: boolean;
}

/**
 * project.load / project.save instantiate every plugin in the edit, so a heavy
 * project (50+ tracks) routinely needs far more than the 5s default RPC timeout.
 * A premature timeout makes a SUCCESSFUL-but-slow load look "degraded", which trips
 * the engine save-guard — and that silently strands every later edit (new tracks,
 * crossfades, …) in the DB only, invisible after the next reopen. 60s gives the
 * load room to finish before we treat it as failed.
 */
const PROJECT_IO_TIMEOUT_MS = 60_000;
/**
 * S-487 (red team S3): one intent answers in milliseconds (apply + swap; the commit is async), so a write that has not
 * answered in 15 s is reported as "may have applied" rather than holding its caller for a minute.
 */
export const CORE_INTENT_TIMEOUT_MS = 15_000;
/** S-496: the methods `coreAppDataCall` forwards (the list in main/services/core-app-data.ts `CORE_APP_DATA_METHODS`). */
export const CORE_APP_DATA_WIRE_METHODS: ReadonlySet<string> = new Set([
  'entity.getData',
  'journal.get',
  'journal.put',
  'pluginData.get',
  'pluginData.put',
  'project.resolveIdentity',
  // S-527: the trash's only remover, on the user's confirm (D-400).
  'project.emptyTrash',
  // What an open set aside, listed and brought back; the files of what comes back are hashed first.
  'project.setAside.list',
  'project.setAside.restore',
  // S-655: D27/D30 content-addressed values; a large base64 field of an entity data value is its own blob
  // (core-data-blobs.ts), named by a `data/<sha>.json` ref inside the value.
  'data.put',
  'data.get',
  // S-652 (ADR 0006 amendment D35): the goal ledger (main/services/goals/core-goal-ledger.ts), answered at the
  // writer's receipt (an append) or from it (a page), so the intent bound holds.
  'goals.append',
  'goals.get',
  'goals.info',
  'goals.compact',
  // S-731 (sas-engine-core ADR 0006 amendment S-731): the song's action log (main/services/core-intent-sink.ts),
  // answered at the writer's receipt (an append) or from it (a page).
  'actions.append',
  'actions.get',
  'actions.info',
  'actions.compact',
]);

/**
 * S-643 (ADR 0006 amendment S-643, RM6): the core-only render-cache methods `coreRenderCacheCall` forwards, with the
 * D27 cache reads and writes the measurement store uses (main/services/core-render-records.ts). A record job waits
 * in the core's render FIFO (behind a running render: at most its 90 s deadline), so those get the render bound.
 */
export const CORE_RENDER_CACHE_WIRE_METHODS: ReadonlySet<string> = new Set([
  'scene.renderBasis',
  'render.list',
  'render.markStale',
  'render.cleanupStale',
  'render.setMastering',
  'entity.getCache',
  'entity.putData',
]);

/** S-643: a record job behind a running render (the core's render deadline is 90 s). */
const CORE_RENDER_CACHE_TIMEOUT_MS = 120_000;

/** Internal only; actual support still comes from the native inspect verdict. */
const CORE_CHECKPOINT_METHODS = new Set([
  'project.checkpoint.inspect', 'project.checkpoint.list', 'project.checkpoint.get', 'project.checkpoint.status',
  'project.operation.status', 'project.checkpoint.capture', 'project.checkpoint.delete', 'project.checkpoint.prune',
  'project.checkpoint.pin', 'project.checkpoint.unpin', 'project.operation.seal', 'project.operation.complete',
  'project.checkpoint.restore', 'project.snapshot',
]);
const CORE_CHECKPOINT_OWNED_METHODS = new Set([
  'intent.submit', 'data.put', 'entity.putData', 'pluginData.put', 'plugin.setState', 'plugin.load', 'plugin.remove',
]);

/** The core ends a copy itself when nothing was copied for 10 min. The time counts anew with each `saveAsProgress` (engine-client-core.ts). */
const CORE_SAVE_AS_TIMEOUT_MS = 10 * 60_000 + 30_000;

/**
 * Scene/folder, project, and MIDI operation methods (scene.*, project.*, midi.*
 * RPCs) for EngineClient, extracted as a mixin from engine-client.ts
 * (god-file split W8). Self-contained; reaches the transport via protected callMethod.
 */
export function SceneProjectMidiMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
  async createScene(name: string, deckId: string = 'loop-a'): Promise<BridgeResult<string>> {
    return this.callMethod<string>('scene.create', { name, deckId });
  }

  /**
   * Get or create a scene by name.
   * If a scene with the given name exists, returns its ID.
   * Otherwise, creates a new scene and returns its ID.
   * @param name Scene name to find or create
   * @returns Result with sceneId and whether it was created
   */
  async getOrCreateScene(name: string): Promise<BridgeResult<{ sceneId: string; created: boolean }>> {
    return this.callMethod<{ sceneId: string; created: boolean }>('scene.getOrCreate', { name });
  }

  /**
   * Rename a scene FolderTrack in the engine and update the name cache.
   * Used during .sas project load to rename display-named scenes to DB UUIDs.
   */
  async renameScene(sceneId: string, newName: string): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('scene.rename', { sceneId, newName });
  }

  async deleteScene(sceneId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('scene.delete', { sceneId });
  }

  async deleteAllScenes(): Promise<BridgeResult<{ deleted: number }>> {
    return this.callMethod<{ deleted: number }>('scene.deleteAll', {});
  }

  /**
   * Duplicate a scene with all its tracks, clips, and plugins
   * @param sourceSceneId ID of the scene to duplicate
   * @param newName Name for the new scene
   * @param targetDeckId Optional deck to assign the new scene to
   * @returns ID of the newly created scene
   */
  async duplicateScene(
    sourceSceneId: string,
    newName: string,
    targetDeckId?: string
  ): Promise<BridgeResult<{ sceneId: string; name: string }>> {
    return this.callMethod<{ sceneId: string; name: string }>('scene.duplicate', {
      sourceSceneId,
      newName,
      targetDeckId: targetDeckId || ''
    });
  }

  /**
   * Copy a single track (MIDI clips + every plugin, including samplers whose
   * sounds live only in the engine project) from any scene into the destination
   * scene's folder. Backs the cross-scene "import track" feature.
   * @param sourceTrackId Engine itemID of the track to copy
   * @param destSceneId Engine itemID of the destination scene FolderTrack
   * @param newSasTrackId App DB UUID stamped on the copy so it rebinds on reopen
   * @returns Engine itemID of the new track
   */
  async copyTrackToScene(
    sourceTrackId: string,
    destSceneId: string,
    newSasTrackId: string
  ): Promise<BridgeResult<{ trackId: string }>> {
    return this.callMethod<{ trackId: string }>('track.copyToScene', {
      sourceTrackId,
      destSceneId,
      newSasTrackId
    });
  }

  async getSceneList(): Promise<BridgeResult<SceneInfo[]>> {
    return this.callMethod<SceneInfo[]>('scene.list');
  }

  async getSceneInfo(sceneId: string): Promise<BridgeResult<SceneInfo>> {
    return this.callMethod<SceneInfo>('scene.info', { sceneId });
  }

  async addTrackToScene(trackId: string, sceneId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('scene.addTrack', { trackId, sceneId });
  }

  async removeTrackFromScene(trackId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('scene.removeTrack', { trackId });
  }

  async setSceneMute(sceneId: string, muted: boolean, opts?: { deckLoad?: boolean }): Promise<BridgeResult<void>> {
    // S-512 (D-383): the flag rides only when set, so every other mute is the same wire as before.
    return this.callMethod<void>('scene.setMute', opts?.deckLoad === true ? { sceneId, muted, deckLoad: true } : { sceneId, muted });
  }

  async activateScene(sceneId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('scene.activate', { sceneId });
  }

  // S-651 (sas-engine-core ADR 0006 amendment S-651 SL1-SL3): a scene's loop range on the engine core, core-only. The
  // core owns it (run state by document and scene, never persisted) and refits or prunes it at a length change, a
  // removal and an open, telling each change as `event.sceneLoopRangeChanged`. `range: null` clears it.
  async sceneSetLoopRange(
    sceneId: string,
    range: { startBar: number; endBar: number } | null
  ): Promise<BridgeResult<CoreSceneLoopReply>> {
    return this.callMethod<CoreSceneLoopReply>('scene.setLoopRange', range === null ? { sceneId, clear: true } : { sceneId, startBar: range.startBar, endBar: range.endBar });
  }

  // S-733 (ADR 0003 amendment S-674 §9, part B): the core's alt-group rotation, core-only. `getState` reads control's
  // pointers (at most one control tick old); `setPinned` is session-only (not an intent, not undoable: the rotor's
  // ROTOR_PIN parameter). Errors: SCENE_NOT_FOUND, ALT_GROUP_NOT_FOUND, INVALID_PARAMS, INTERNAL_ERROR (no playback).
  async altGroupsGetState(sceneId: string): Promise<BridgeResult<CoreAltGroupsState>> {
    return this.callMethod<CoreAltGroupsState>('altGroups.getState', { sceneId });
  }

  async altGroupsSetPinned(sceneId: string, groupId: string, pinned: boolean): Promise<BridgeResult<CoreAltSetPinnedReply>> {
    return this.callMethod<CoreAltSetPinnedReply>('altGroups.setPinned', { sceneId, groupId, pinned });
  }

  /** S-651: the open document's scene loop ranges (only the scenes that have one). */
  async sceneGetLoopRanges(): Promise<BridgeResult<{ ranges: Record<string, { startBar: number; endBar: number }> }>> {
    return this.callMethod<{ ranges: Record<string, { startBar: number; endBar: number }> }>('scene.getLoopRanges', {});
  }

  // S-374: a scene's LEVEL — the scene folder's own Volume & Pan (every scene is a submix folder).
  // Thin pass-throughs: the engine clamps (−60..+6 dB), answers SCENE_NOT_FOUND for an unknown
  // scene and emits `sceneStateChanged {sceneId, property: 'volume', value}` after a set; an engine
  // from before S-374 answers METHOD_NOT_FOUND (scene-level-service degrades on it).
  async sceneSetVolume(sceneId: string, volumeDb: number): Promise<BridgeResult<{ success: boolean; volumeDb: number }>> {
    return this.callMethod<{ success: boolean; volumeDb: number }>('scene.setVolume', { sceneId, volumeDb });
  }

  async sceneGetVolume(sceneId: string): Promise<BridgeResult<{ volumeDb: number }>> {
    return this.callMethod<{ volumeDb: number }>('scene.getVolume', { sceneId });
  }

  /**
   * The engine's batched `sceneLevels` event stream (~15 Hz, change-suppressed — one event for
   * every scene folder). Managed by scene-level-stream.ts (refcounted card meters, window visibility).
   */
  async sceneSetLevelStreaming(
    enabled: boolean,
    intervalMs?: number
  ): Promise<BridgeResult<{ enabled: boolean; intervalMs: number }>> {
    return this.callMethod<{ enabled: boolean; intervalMs: number }>(
      'scene.setLevelStreaming',
      intervalMs !== undefined ? { enabled, intervalMs } : { enabled }
    );
  }

  // ============================================
  // Project Operations (Milestone 5)
  // ============================================

  async projectNew(name: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('project.new', { name });
  }

  /**
   * @param opts.dormantTracks S-140 (engine L1): frozen tracks whose plugins load as dormant
   *   placeholders — `{sasTrackId, engineTrackId?}`, matched sasTrackId first. Older engines read
   *   only `filePath` and ignore it.
   */
  async projectLoad(
    filePath: string,
    opts?: { dormantTracks?: readonly DormantTrackRequest[] }
  ): Promise<BridgeResult<ProjectLoadResult>> {
    const params: Record<string, unknown> = { filePath };
    if (opts?.dormantTracks && opts.dormantTracks.length > 0) params.dormantTracks = opts.dormantTracks.map((t) => ({ ...t }));
    return this.callMethod<ProjectLoadResult>('project.load', params, 0, PROJECT_IO_TIMEOUT_MS);
  }

  async projectSave(filePath?: string): Promise<BridgeResult<ProjectSaveResult>> {
    // Generational backup of the file we are about to overwrite. project.save
    // is the ONLY writer of the .sasproj, and the .sasproj is the ONLY store
    // of live plugin state — a save from a bad engine state (riff-daddy,
    // 2026-07-03) is otherwise unrecoverable. Every save path funnels through
    // this method, so this is the one chokepoint. Backup failures are logged
    // and swallowed: they must never block the save itself.
    try {
      let targetPath: string | undefined = filePath;
      if (targetPath === undefined) {
        const info = await this.projectGetInfo();
        targetPath = info.ok && info.data?.filePath ? info.data.filePath : undefined;
      }
      if (targetPath) {
        const { rotateProjectBackup } = await import('../sasproj-backup');
        const backup = rotateProjectBackup(targetPath);
        if (backup.ok && backup.backupPath) {
          console.log(`[EngineClient] Rotated .sasproj backup: ${backup.backupPath}`);
        } else if (!backup.ok) {
          console.warn(`[EngineClient] .sasproj backup failed (save continues): ${backup.error}`);
        }
      }
    } catch (backupErr) {
      console.warn('[EngineClient] .sasproj backup step failed (save continues):', backupErr);
    }

    const params: Record<string, unknown> = {};
    if (filePath !== undefined) {
      params.filePath = filePath;
    }
    return this.callMethod<ProjectSaveResult>('project.save', params, 0, PROJECT_IO_TIMEOUT_MS);
  }

  async projectGetInfo(): Promise<BridgeResult<ProjectInfo>> {
    return this.callMethod<ProjectInfo>('project.info');
  }

  async projectClose(saveChanges: boolean): Promise<BridgeResult<void>> {
    return this.callMethod<void>('project.close', { saveChanges });
  }

  // ============================================
  // S-483 (doc 12 §2.2): the engine core's package lifecycle. Core-only: the C++ engine answers METHOD_NOT_FOUND
  // for project.saveAs / project.snapshot and has no package. Replies are returned raw (`unknown`); the core project
  // session shape-checks them (core-project-client.ts), which is their only caller.
  // ============================================

  /** `project.open {path}` → `{success, path, seq, committed, replayed, mode, stale, notices}` (control.rs). */
  async coreProjectOpen(packagePath: string): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.open', { path: packagePath }, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /** `project.new {name, path, scene?}`: the core creates the package, with its first scene in it, and opens it. */
  async coreProjectNew(packagePath: string, name: string, scene?: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.new', { name, path: packagePath, ...(scene ? { scene } : {}) }, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /** `project.save {}`: one commit (`{success:false, errorCode:'SAVE_NOTHING_TO_SAVE'}` counts as success). */
  async coreProjectSave(): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.save', {}, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /**
   * `project.saveAs {path}` (core ask C-7): copy the open package to `path` and move the document there.
   * `replace` (C-7 amendment 3) is sent only when true: the core then replaces an existing project at `path`. Only a
   * caller that holds the user's confirmation of that exact path, or a tool call that names it, may pass it.
   * `leaveOut` likewise: save without the files that are missing (after a `SAVE_AS_SOUNDS_MISSING` that named them).
   * `cancelToken` names this copy in its progress notices and to {@link coreProjectSaveAsCancel}.
   */
  async coreProjectSaveAs(packagePath: string, replace = false, leaveOut = false, cancelToken?: string): Promise<BridgeResult<unknown>> {
    const params = { path: packagePath, ...(replace ? { replace: true } : {}), ...(leaveOut ? { leaveOut: true } : {}), ...(cancelToken ? { cancelToken } : {}) };
    return this.callMethod<unknown>('project.saveAs', params, 0, CORE_SAVE_AS_TIMEOUT_MS);
  }

  /** `project.saveAsCancel {cancelToken}` -> `{cancelled, why?}`: that Save As answers `SAVE_AS_CANCELLED` and leaves nothing. */
  async coreProjectSaveAsCancel(cancelToken: string): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.saveAsCancel', { cancelToken });
  }

  /**
   * #233 item 10 follow-up: `project.export {dest}`: the open package copied whole to `dest` (a new .sasproject), the
   * document staying where it is. A save point: the core rebuilds stopped plugin edits first and answers `warnings`.
   */
  async coreProjectExport(dest: string): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.export', { dest }, 0, CORE_SAVE_AS_TIMEOUT_MS);
  }

  /** `project.close {}`: the core always commits before it releases the package. */
  async coreProjectClose(timeoutMs: number = PROJECT_IO_TIMEOUT_MS): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.close', {}, 0, timeoutMs);
  }

  /** `project.snapshot` → `{seq, committed, mode, readOnly, undo, session, stale, schedule, project}`. */
  async coreProjectSnapshot(): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.snapshot', {}, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /** S-485: `project.clips {clipIds}` (every clip when omitted) → `{clips: [{id, notes: [{start, dur, pitch, vel}]}]}`. */
  async coreProjectClips(clipIds?: string[]): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('project.clips', clipIds ? { clipIds } : {}, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /**
   * S-487 (L5 S4): `intent.submit {command, params, actor, group?, baseSeq?}` (an `intent.batch` too). A write: the
   * client never replays it after a drop (callMethod's maybe-applied rule), and `RPC_TIMEOUT` means "maybe applied".
   * Its only caller is core-intents.ts, which shape-checks the reply.
   */
  /** S-669: strictly bounded internal forwarding; no public tool or native capability advertisement. */
  async coreCheckpointCall(method: string, params: Record<string, unknown>, lease: CoreCheckpointPeerLease): Promise<BridgeResult<unknown>> {
    const owned = CORE_CHECKPOINT_OWNED_METHODS.has(method);
    if ((!CORE_CHECKPOINT_METHODS.has(method) && !owned) ||
        (owned && (!params.checkpointOperation || typeof params.checkpointOperation !== 'object' || Array.isArray(params.checkpointOperation)))) {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Not an admitted checkpoint method.' };
    }
    return this.callCheckpointMethodOnce(method, params, lease, 35_000);
  }

  async coreIntentSubmit(params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('intent.submit', params, 0, CORE_INTENT_TIMEOUT_MS);
  }

  /** S-487: `intent.undo` / `intent.redo {actor, baseSeq?}` → `{seq, scope, undoes|redoes, steps?}`. */
  async coreIntentStep(undo: boolean, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>(undo ? 'intent.undo' : 'intent.redo', params, 0, CORE_INTENT_TIMEOUT_MS);
  }

  /** S-487: `intent.log {fromSeq, limit}` → `{entries, firstSeq, lastSeq}` (a read). */
  async coreIntentLog(params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('intent.log', params, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /** P4a (S-871, D-679): `intent.history {limit}` → the top of the undo and redo stacks (a read, control only). */
  async coreIntentHistory(params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('intent.history', params, 0, PROJECT_IO_TIMEOUT_MS);
  }

  /** S-487: `entity.putData {target, key, value, persist?, undo?, ifRef?, actor, group?}` (doc 12 §8). */
  async coreEntityPutData(params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.callMethod<unknown>('entity.putData', params, 0, CORE_INTENT_TIMEOUT_MS);
  }

  /**
   * S-496 (L5 S6): the core's app-data methods (`entity.getData`, `journal.*`, `pluginData.get/put`,
   * `project.resolveIdentity`), allow-listed so nothing else can be sent through here. Its only caller is
   * core-app-data.ts, which shape-checks the reply. A side write is answered at acceptance (doc 12 §8.1), so the
   * intent timeout bounds it; `project.resolveIdentity` may commit (a fresh id), so it gets the project I/O bound.
   */
  async coreAppDataCall(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    if (!CORE_APP_DATA_WIRE_METHODS.has(method)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: `${method} is not a core app-data method` };
    }
    const timeout = method.startsWith('project.') ? PROJECT_IO_TIMEOUT_MS : CORE_INTENT_TIMEOUT_MS;
    return this.callMethod<unknown>(method, params, 0, timeout);
  }

  /**
   * S-643: one of `CORE_RENDER_CACHE_WIRE_METHODS` on the core (a project of the engine core only; the C++ engine has
   * none of them). `entity.putData` is forwarded only as a `persist: "cache"` write (the measurement store's); a truth
   * write takes core-entity-data.ts's one ordered path per key.
   */
  async coreRenderCacheCall(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    if (!CORE_RENDER_CACHE_WIRE_METHODS.has(method)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: `${method} is not a core render-cache method` };
    }
    if (method === 'entity.putData' && params.persist !== 'cache') {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: 'only a persist: "cache" entity.putData is forwarded here' };
    }
    const timeout = method === 'entity.getCache' || method === 'entity.putData' ? CORE_INTENT_TIMEOUT_MS : CORE_RENDER_CACHE_TIMEOUT_MS;
    return this.callMethod<unknown>(method, params, 0, timeout);
  }

  // ============================================
  // MIDI Operations (Milestone 6)
  // ============================================

  /**
   * Create a MIDI clip with notes on a track.
   *
   * Note positions/durations are ALWAYS quarter notes on the wire. For
   * denominator≠4 meters the engine scales them to denominator-unit Edit
   * beats internally (× den/4) — callers never pre-scale.
   *
   * @param trackId - Track ID to add the clip to
   * @param startTime - Start time in seconds
   * @param endTime - End time in seconds
   * @param tempo - Tempo in BPM
   * @param notes - Array of MIDI notes [{pitch, startBeat, durationBeats, velocity, channel}] (quarter-note units)
   * @param timeSigDenominator - Optional scene-meter denominator. Omitted →
   *                             wire param omitted (engine default 4 = legacy
   *                             behavior; old-engine compatible).
   */
  async createMidiClip(
    trackId: string,
    startTime: number,
    endTime: number,
    tempo: number,
    notes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel?: number }>,
    timeSigDenominator?: number
  ): Promise<BridgeResult<number>> {
    const params: Record<string, unknown> = {
      trackId,
      startTime,
      endTime,
      tempo,
      notes,
    };
    if (timeSigDenominator !== undefined) {
      if (!Number.isInteger(timeSigDenominator) || timeSigDenominator <= 0) {
        return {
          ok: false,
          error: `timeSigDenominator must be a positive integer (got ${timeSigDenominator})`,
        };
      }
      params.timeSigDenominator = timeSigDenominator;
    }
    const result = await this.callMethod<number>('midi.createClip', params);
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'midiChanged', value: true });
    }
    return result;
  }

  /**
   * Clear all MIDI clips from a track.
   * @param trackId - Track ID to clear clips from
   */
  async clearMidiClips(trackId: string): Promise<BridgeResult<number>> {
    const result = await this.callMethod<number>('midi.clearClips', { trackId });
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'midiChanged', value: true });
    }
    return result;
  }

  /**
   * Clear all audio (wave) clips from a track.
   * @param trackId - Track ID to clear clips from
   */
  async clearAudioClips(trackId: string): Promise<BridgeResult<number>> {
    return this.callMethod<number>('audio.clearClips', { trackId });
  }

  /**
   * Get all MIDI notes from a track's clips.
   *
   * Returned note positions/durations are ALWAYS quarter notes on the wire.
   * For denominator≠4 meters pass the scene's denominator so the engine
   * scales its stored denominator-unit Edit beats back to quarter notes
   * (× 4/den — the inverse of createMidiClip's write scaling).
   *
   * @param trackId - Track ID to query
   * @param timeSigDenominator - Optional scene-meter denominator. Omitted →
   *                             wire param omitted (engine default 4 = legacy
   *                             behavior; old-engine compatible).
   * @returns Array of clip data, each containing timing and notes
   */
  async getTrackMidiNotes(trackId: string, timeSigDenominator?: number): Promise<BridgeResult<{
    clips: Array<{
      startTime: number;
      endTime: number;
      notes: Array<{
        pitch: number;
        startBeat: number;
        durationBeats: number;
        velocity: number;
        channel: number;
      }>;
    }>;
  }>> {
    const params: Record<string, unknown> = { trackId };
    if (timeSigDenominator !== undefined) {
      if (!Number.isInteger(timeSigDenominator) || timeSigDenominator <= 0) {
        return {
          ok: false,
          error: `timeSigDenominator must be a positive integer (got ${timeSigDenominator})`,
        };
      }
      params.timeSigDenominator = timeSigDenominator;
    }
    return this.callMethod<{
      clips: Array<{
        startTime: number;
        endTime: number;
        notes: Array<{
          pitch: number;
          startBeat: number;
          durationBeats: number;
          velocity: number;
          channel: number;
        }>;
      }>;
    }>('midi.getTrackNotes', params);
  }

  /**
   * MIDI Panic - reset all external plugins to clear stuck notes.
   * Calls AudioPluginInstance::reset() on every VST3/AU plugin in the edit.
   * @returns Result with number of plugins reset
   */
  async midiPanic(): Promise<BridgeResult<{ success: boolean; pluginsReset: number }>> {
    return this.callMethod<{ success: boolean; pluginsReset: number }>('midi.panic');
  }
  };
}
