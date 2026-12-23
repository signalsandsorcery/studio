import { lazyFreezeOperation } from '../../shared/freeze/freeze-operation-state';
import type { TrackFreezeState } from '../../shared/types/plugin-sdk.types';
import { DEFAULT_ENGINE_BPM } from '../../shared/utils/bpm-clamp';
import { toErrorMessage } from '../../shared/utils/error-message';
import { renderTrackStem, stemInputs, stemWav } from './browserFreezeRender';
import {
  discardStem, readStem, hasStem, stemFields, stemKey, stemSignature, wavePath, writeStem, type StemRecord,
} from './browserFreezeStorage';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import { loadProjectState, SCENE_NOT_FOUND, type BrowserSceneRecord } from './browserProjectPersistence';
import type { BrowserProjectSession } from './browserProjectSession';

type FreezeChange = (change: { trackId: string; frozen: boolean }) => void;
type FreezeMethod = 'getTrackFreezeState' | 'freezeTrack' | 'unfreezeTrack';
type Batch = { success: boolean; done?: string[]; skipped?: string[]; failed?: string[]; error?: string };
/** What the page hears of each render, as Desktop's render lock sends it. */
export type FreezeRenderEvent =
  | { type: 'transition:render-started'; kind: 'track-freeze' }
  | { type: 'transition:render-finished'; kind: 'track-freeze'; success: boolean; error?: string };
type Counts = { freezable: number; frozen: number };
type Source = { track: BrowserPluginTrack; scene: BrowserSceneRecord; bpm: number; key: string };

async function state(freezable: boolean, record?: StemRecord): Promise<TrackFreezeState> {
  return {
    frozen: !!record, freezable, stale: false, staleReasons: [], missingDeps: [], deps: [], latentFreshFreeze: false,
    ...(record && { freezeId: record.freezeId, frozenAt: record.frozenAt, wavPath: await wavePath(record) }),
  };
}

function canFreeze(track: BrowserPluginTrack): boolean {
  return track.contentType !== 'audio';
}

async function fresh(source: Source): Promise<StemRecord | undefined> {
  const record = readStem(source.key);
  if (!record) return;
  const signature = await stemSignature(stemInputs(source.track), source.scene, source.bpm);
  if (signature !== record.signature) return;
  try {
    if (await hasStem(record)) return record;
  } catch { /* An evicted WAV restores the live track. */ }
}

/** Web analogue of the core per-track swap and runCoreSceneFreezeBatch. */
export class BrowserFreeze {
  private listeners = new Set<FreezeChange>();
  private busy = false;

  constructor(
    private readonly session: BrowserProjectSession,
    private readonly sync: () => void,
    private readonly stop: () => void,
    private readonly rendering: (event: FreezeRenderEvent) => void = () => {},
  ) {}

  private projectId(): string { return this.session.id(); }

  readonly subscribe = (listener: FreezeChange): (() => void) => {
    if (!this.listeners.size) window.addEventListener('sas:freeze-changed', this.onEdit);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) window.removeEventListener('sas:freeze-changed', this.onEdit);
    };
  };

  // Like Electron, a sound edit releases the frozen voice. Keep mix edits
  // independent. A later event supersedes a pending digest of the old edit.
  private check = 0;
  private readonly onEdit = (): void => {
    const revision = ++this.check;
    const pid = this.projectId();
    const project = loadProjectState(pid);
    for (const track of getBrowserPluginStateStore().listAllTracks()) {
      const key = stemKey(pid, track);
      const record = readStem(key);
      const scene = project.scenes[track.sceneId];
      if (!scene || !record) continue;
      void stemSignature(stemInputs(track), scene, project.bpm ?? DEFAULT_ENGINE_BPM).then(async signature => {
        if (revision !== this.check || record.signature === signature) return;
        const removed = await this.session.write(() => {
          if (revision !== this.check || pid !== this.projectId() || record.freezeId !== readStem(key)?.freezeId) return false;
          localStorage.removeItem(key);
          return true;
        });
        if (!removed) return;
        void discardStem(record);
        for (const listener of this.listeners) listener({ trackId: track.id, frozen: false });
      }).catch(() => { /* A stale record is still ignored by fresh() and playback. */ });
    }
  };

  private source(pid: string, sceneId: string, pluginId: string, id: string): Source {
    if (pid !== this.projectId()) throw Error('Project changed during freeze');
    const project = loadProjectState(pid);
    const scene = project.scenes[sceneId];
    const track = getBrowserPluginStateStore().listSceneTracks(sceneId)
      .find(t => t.id === id && t.pluginId === pluginId);
    if (!scene || !track) throw Error('Unknown track in this scene');
    return { track, scene, bpm: project.bpm ?? DEFAULT_ENGINE_BPM, key: stemKey(pid, track) };
  }

  private async swap(pid: string, source: Source, frozen: boolean, force = false): Promise<TrackFreezeState> {
    const { track, scene, bpm, key } = source;
    if (!canFreeze(track)) throw Error('Track has no instrument to freeze');
    const previous = readStem(key);
    const publish = this.session.prepareWrite();
    let next: StemRecord | undefined;
    if (frozen) {
      if (!force && previous && await fresh(source)) return state(true, previous);
      const input = stemInputs(track);
      const fields = stemFields(input, scene, bpm);
      const signature = await stemSignature(input, scene, bpm);
      this.rendering({ type: 'transition:render-started', kind: 'track-freeze' });
      try {
        const audio = await renderTrackStem(track, scene, bpm, 48000, input);
        next = { freezeId: crypto.randomUUID(), frozenAt: new Date().toISOString(), signature };
        await writeStem(next, stemWav(audio));
        // Render and file writes yield to the editor. Only publish after the
        // file closes and the same project still owns these exact inputs.
        await publish(() => {
          const now = this.source(pid, track.sceneId, track.pluginId, track.id);
          const current = readStem(key);
          // A sound edit retires its old WAV asynchronously. That removal
          // is safe. A different committed replacement takes precedence.
          if (now.key !== key || stemFields(stemInputs(now.track), now.scene, now.bpm) !== fields ||
              (current && current.freezeId !== previous?.freezeId)) throw Error('Track changed during freeze');
          localStorage.setItem(key, JSON.stringify(next));
        });
        this.rendering({ type: 'transition:render-finished', kind: 'track-freeze', success: true });
      } catch (error) {
        this.rendering({ type: 'transition:render-finished', kind: 'track-freeze', success: false, error: toErrorMessage(error) });
        if (next) await discardStem(next);
        throw error;
      }
    } else {
      await publish(() => {
        if (readStem(key)?.freezeId !== previous?.freezeId) throw Error('Track changed during unfreeze');
        localStorage.removeItem(key);
      });
    }
    if (previous) void discardStem(previous);
    this.sync();
    for (const listener of this.listeners) listener({ trackId: track.id, frozen });
    return state(true, next);
  }

  async track(
    pluginId: string, sceneId: string | null | undefined, method: FreezeMethod, args: unknown[],
  ): Promise<TrackFreezeState> {
    if (!sceneId || typeof args[0] !== 'string') throw Error('Track and scene required');
    const pid = this.projectId();
    const source = this.source(pid, sceneId, pluginId, args[0]);
    if (method === 'getTrackFreezeState') return state(canFreeze(source.track), await fresh(source));
    const options = args[1];
    const force = !!options && typeof options === 'object' && 'force' in options && options.force === true;
    if (this.busy) throw Error('Freeze already in progress');
    this.busy = true;
    // Play waits for a freeze, as on Desktop. Unfreeze renders nothing, so Play need not wait.
    const operation = lazyFreezeOperation();
    try {
      if (method === 'freezeTrack') {
        operation.begin(source.track.name || source.track.id, 1);
        operation.startItem(source.track.name || source.track.id);
      }
      this.stop();
      return await this.swap(pid, source, method === 'freezeTrack', force);
    } finally {
      this.busy = false;
      operation.end();
    }
  }

  /** `operationId`: the Freeze all this scene is part of. */
  async scene(pid: string, sceneId: string, frozen: boolean, operationId?: string): Promise<Batch> {
    try { this.session.assertCurrent(); } catch (error) { return { success: false, error: toErrorMessage(error) }; }
    if (pid !== this.projectId()) return { success: false, error: 'Scene not found in the active project' };
    if (!sceneId || !Object.hasOwn(loadProjectState(pid).scenes, sceneId)) {
      return { success: false, error: SCENE_NOT_FOUND };
    }
    if (this.busy) return { success: false, error: 'Freeze already in progress' };
    const members = getBrowserPluginStateStore().listSceneTracks(sceneId);
    if (!members.length) return { success: false, error: 'Scene has no tracks' };
    const done: string[] = [], skipped: string[] = [], failed: string[] = [];
    this.busy = true;
    const operation = lazyFreezeOperation(operationId);
    try {
      if (frozen) operation.begin(loadProjectState(pid).scenes[sceneId].name || 'scene', members.length);
      this.stop();
      for (const member of members) {
        const name = member.name || member.id;
        operation.startItem(name);
        try {
          const source = this.source(pid, sceneId, member.pluginId, member.id);
          if (!canFreeze(source.track) || frozen === !!(await fresh(source))) {
            skipped.push(name);
            continue;
          }
          await this.swap(pid, source, frozen);
          done.push(name);
        } catch (error) {
          failed.push(name + ': ' + toErrorMessage(error));
        }
      }
      return { success: !failed.length, done, skipped, failed };
    } finally {
      this.busy = false;
      operation.end();
    }
  }

  async states(pid = this.projectId()): Promise<{ success: boolean; states: Record<string, Counts> }> {
    const states: Record<string, Counts> = Object.create(null);
    if (pid !== this.projectId()) return { success: false, states };
    const project = loadProjectState(pid);
    for (const scene of Object.values(project.scenes)) {
      const members = getBrowserPluginStateStore().listSceneTracks(scene.id);
      const eligible = members.filter(canFreeze);
      const records = await Promise.all(eligible.map(track => fresh({
        track, scene, bpm: project.bpm ?? DEFAULT_ENGINE_BPM, key: stemKey(pid, track),
      })));
      states[scene.id] = { frozen: records.filter(Boolean).length, freezable: eligible.length };
    }
    return { success: pid === this.projectId(), states };
  }
}
