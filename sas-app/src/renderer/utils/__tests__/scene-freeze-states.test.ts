/**
 * S-124 — the renderer half of the per-track ❄ count. Main pushes
 * `freeze:track-changed` after each track commits; every push re-reads the
 * aggregates, and overlapping reads never let an older answer pull the count
 * backwards.
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import {
  createLatestSceneFreezeStatesReader,
  subscribeFreezeTrackChanged,
  type SceneFreezeStates,
  type SceneFreezeStatesReply,
} from '../scene-freeze-states';

type Listener = (payload: { trackId: string; frozen: boolean }) => void;
const reply = (frozen: number, freezable = 3): SceneFreezeStatesReply => ({
  success: true,
  states: { scene: { frozen, freezable } },
});
const label = (s: SceneFreezeStates | null): string | null =>
  s?.scene ? `${s.scene.frozen}/${s.scene.freezable}` : null;

/** A deferred read: resolve it whenever the test decides (out of order). */
function deferred(): { promise: Promise<SceneFreezeStatesReply>; resolve: (r: SceneFreezeStatesReply) => void } {
  let resolve!: (r: SceneFreezeStatesReply) => void;
  const promise = new Promise<SceneFreezeStatesReply>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const w = window as unknown as { electronAPI?: unknown };
afterEach(() => {
  delete w.electronAPI;
});

describe('per-track pushes tick the count', () => {
  it('a batch of 3: 0/3, then one re-read per push — 1/3, 2/3, 3/3', async () => {
    let frozen = 0;
    let listener: Listener | null = null;
    w.electronAPI = {
      projectBinding: {
        onFreezeTrackChanged: (cb: Listener): (() => void) => {
          listener = cb;
          return (): void => {
            listener = null;
          };
        },
      },
    };
    const read = createLatestSceneFreezeStatesReader(async () => reply(frozen));
    const seen: Array<string | null> = [label(await read())];
    const reads: Array<Promise<void>> = [];
    const unsubscribe = subscribeFreezeTrackChanged(() => {
      reads.push(read().then((s) => void seen.push(label(s))));
    });

    for (const trackId of ['t1', 't2', 't3']) {
      frozen += 1; // main commits the track, then pushes
      listener!({ trackId, frozen: true });
      await Promise.all(reads);
    }

    expect(seen).toEqual(['0/3', '1/3', '2/3', '3/3']);
    unsubscribe();
    expect(listener).toBeNull();
  });
});

describe('overlapping reads', () => {
  it('an OLDER answer arriving after a newer one is dropped (never 2/3 → 1/3)', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first, second];
    const read = createLatestSceneFreezeStatesReader(() => queue.shift()!.promise);

    const older = read();
    const newer = read();
    second.resolve(reply(2));
    expect(label(await newer)).toBe('2/3');
    first.resolve(reply(1));
    expect(await older).toBeNull();
  });

  it('answers arriving in order both apply', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first, second];
    const read = createLatestSceneFreezeStatesReader(() => queue.shift()!.promise);

    const a = read();
    const b = read();
    first.resolve(reply(1));
    expect(label(await a)).toBe('1/3');
    second.resolve(reply(2));
    expect(label(await b)).toBe('2/3');
  });

  it('a failed read yields null and does not block the next one', async () => {
    const replies: SceneFreezeStatesReply[] = [{ success: false, error: 'no project' }, reply(1)];
    const read = createLatestSceneFreezeStatesReader(async () => replies.shift()!);
    expect(await read()).toBeNull();
    expect(label(await read())).toBe('1/3');
  });
});

describe('a preload that predates the push (the app has not restarted since the renderer hot-reloaded)', () => {
  it('subscribing is a harmless no-op', () => {
    w.electronAPI = { projectBinding: {} };
    const unsubscribe = subscribeFreezeTrackChanged(() => undefined);
    expect(() => unsubscribe()).not.toThrow();
    delete w.electronAPI;
    expect(() => subscribeFreezeTrackChanged(() => undefined)()).not.toThrow();
  });
});
