/**
 * S-374 (D-166) — the scene cards' meters, read in place by each card (a 15 Hz frame never
 * re-renders the scene list: each meter subscribes to ITS scene).
 *
 * A card shows only a TRUE scene meter (D-167 ruling 3: the meter represents reality):
 *   - the scene editor (loop-a): the engine's post-fader scene meter (`scene:levels`, from each
 *     scene folder's Level Meter, after its level). Change-suppressed, so the last frame of a
 *     scene stands until the next.
 *   - the arrangement plays in its own Edit. With scene folders (S-374b) its frames carry each
 *     scene folder's post-fader meter (`scenes`) — the card shows that. Without them (an older
 *     engine, or a scene the arrangement doesn't play) the card's meter is UNAVAILABLE while the
 *     arrangement plays — shown as no meter, never as an estimate. Either way the scene editor's
 *     meter comes back 500 ms after the last arrangement frame (the stream stops with the arrangement).
 */

export type SceneMeterState =
  /** dBFS, −120 = silence. */
  | { kind: 'level'; peakDb: number; clipped: boolean }
  /** No true scene meter right now (the arrangement is playing). */
  | { kind: 'unavailable' };

export interface SceneMeterStore {
  get(sceneId: string): SceneMeterState | null;
  subscribe(sceneId: string, listener: () => void): () => void;
  /** A `scene:levels` frame (DB scene ids). */
  setSceneLevels(levels: Record<string, { leftDb: number; rightDb: number; clipped: boolean }>): void;
  /** An `engine:arrangementLevels` frame arrived: the arrangement is playing (with its scene meters, S-374b). */
  noteArrangementFrame(frame?: { scenes?: Record<string, { leftDb: number; rightDb: number; clipped: boolean }> }): void;
  dispose(): void;
}

export const ARRANGEMENT_METER_TTL_MS = 500;
const SILENT_DB = -120;
const UNAVAILABLE: SceneMeterState = { kind: 'unavailable' };

function peakOf(...values: Array<number | undefined>): number {
  let peak = SILENT_DB;
  for (const v of values) if (typeof v === 'number' && Number.isFinite(v) && v > peak) peak = v;
  return peak;
}

function same(a: SceneMeterState | null, b: SceneMeterState | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === 'unavailable' || (b.kind === 'level' && a.peakDb === b.peakDb && a.clipped === b.clipped);
}

export function createSceneMeterStore(opts?: {
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): SceneMeterStore {
  const setTimer = opts?.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = opts?.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const engine = new Map<string, { peakDb: number; clipped: boolean }>();
  /** S-374b: the arrangement's scene folder meters (the last frame's). */
  let arrangement = new Map<string, { peakDb: number; clipped: boolean }>();
  const shown = new Map<string, SceneMeterState | null>();
  const listeners = new Map<string, Set<() => void>>();
  let arrangementPlaying = false;
  let expiry: unknown = null;

  const reading = (sceneId: string): SceneMeterState | null => {
    if (arrangementPlaying) {
      const a = arrangement.get(sceneId);
      return a ? { kind: 'level', peakDb: a.peakDb, clipped: a.clipped } : UNAVAILABLE;
    }
    const e = engine.get(sceneId);
    return e ? { kind: 'level', peakDb: e.peakDb, clipped: e.clipped } : null;
  };

  const refresh = (sceneIds: Iterable<string>): void => {
    for (const sceneId of sceneIds) {
      const next = reading(sceneId);
      if (same(shown.get(sceneId) ?? null, next)) continue;
      shown.set(sceneId, next);
      for (const listener of [...(listeners.get(sceneId) ?? [])]) listener();
    }
  };
  const everyScene = (): Set<string> => new Set<string>([...listeners.keys(), ...engine.keys(), ...arrangement.keys()]);

  return {
    get: (sceneId: string): SceneMeterState | null => shown.get(sceneId) ?? reading(sceneId),
    subscribe(sceneId: string, listener: () => void): () => void {
      let set = listeners.get(sceneId);
      if (!set) listeners.set(sceneId, (set = new Set()));
      set.add(listener);
      return (): void => {
        set?.delete(listener);
      };
    },
    setSceneLevels(levels): void {
      for (const [sceneId, l] of Object.entries(levels)) {
        engine.set(sceneId, { peakDb: peakOf(l.leftDb, l.rightDb), clipped: l.clipped === true });
      }
      refresh(Object.keys(levels));
    },
    noteArrangementFrame(frame): void {
      const next = new Map<string, { peakDb: number; clipped: boolean }>();
      for (const [sceneId, l] of Object.entries(frame?.scenes ?? {})) {
        next.set(sceneId, { peakDb: peakOf(l.leftDb, l.rightDb), clipped: l.clipped === true });
      }
      const touched = arrangementPlaying ? new Set<string>([...arrangement.keys(), ...next.keys()]) : everyScene();
      for (const sceneId of next.keys()) touched.add(sceneId);
      arrangement = next;
      arrangementPlaying = true;
      refresh(touched);
      if (expiry !== null) clearTimer(expiry);
      expiry = setTimer((): void => {
        expiry = null;
        arrangementPlaying = false;
        const gone = everyScene();
        arrangement = new Map();
        refresh(gone);
      }, ARRANGEMENT_METER_TTL_MS);
    },
    // Stops the expiry timer only: the cards unsubscribe themselves (a StrictMode remount keeps them).
    dispose(): void {
      if (expiry !== null) clearTimer(expiry);
      expiry = null;
    },
  };
}
