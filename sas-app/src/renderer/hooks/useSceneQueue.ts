/**
 * S-921 (D-726): loop-a's playing scene and its queued scene, from the main process (services/scene-queue-state.ts):
 * read once at mount, then pushed on every change (`deck:scene-queue-changed`). Null until the first read answers or
 * when the preload predates it.
 */
import { useEffect, useState } from 'react';

export interface SceneQueueState {
  playing: boolean;
  activeSceneId: string | null;
  playingSceneId: string | null;
  queuedSceneId: string | null;
}

function pick(v: unknown): SceneQueueState | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const id = (x: unknown): string | null => (typeof x === 'string' && x ? x : null);
  return { playing: o.playing === true, activeSceneId: id(o.activeSceneId), playingSceneId: id(o.playingSceneId), queuedSceneId: id(o.queuedSceneId) };
}

export function useSceneQueue(): SceneQueueState | null {
  const [state, setState] = useState<SceneQueueState | null>(null);
  useEffect(() => {
    const deck = typeof window !== 'undefined' ? window.electronAPI?.deck : undefined;
    if (!deck || typeof deck.onSceneQueueChanged !== 'function') return undefined;
    let live = true;
    const off = deck.onSceneQueueChanged((s: unknown) => {
      if (live) setState(pick(s));
    });
    if (typeof deck.getSceneQueue === 'function') {
      void deck
        .getSceneQueue()
        .then((s: unknown) => {
          if (live) setState((prev) => prev ?? pick(s));
        })
        .catch(() => undefined);
    }
    return (): void => {
      live = false;
      off();
    };
  }, []);
  return state;
}
