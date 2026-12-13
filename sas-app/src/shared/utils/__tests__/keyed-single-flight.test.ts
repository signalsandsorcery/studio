/**
 * createKeyedSingleFlight — coalesces concurrent same-key calls (used to collapse
 * the renderer's synth-track load re-trigger storm).
 */

import { describe, it, expect, jest } from '@jest/globals';
import { createKeyedSingleFlight } from '../keyed-single-flight';

describe('createKeyedSingleFlight', () => {
  it('coalesces concurrent calls for the same key into one underlying run', async () => {
    const sf = createKeyedSingleFlight<number>();
    let runs = 0;
    let resolve!: (v: number) => void;
    const fn = (): Promise<number> => { runs++; return new Promise<number>((r) => { resolve = r; }); };

    const a = sf.run('scene-1', fn);
    const b = sf.run('scene-1', fn);
    const c = sf.run('scene-1', fn);

    expect(runs).toBe(1);               // only one real run
    expect(sf.inFlightCount()).toBe(1);
    resolve(42);
    await expect(Promise.all([a, b, c])).resolves.toEqual([42, 42, 42]); // all share the result
    expect(sf.inFlightCount()).toBe(0);
  });

  it('runs different keys independently', async () => {
    const sf = createKeyedSingleFlight<string>();
    let runs = 0;
    const fn = (val: string) => async (): Promise<string> => { runs++; return val; };
    const [a, b] = await Promise.all([sf.run('s1', fn('a')), sf.run('s2', fn('b'))]);
    expect([a, b]).toEqual(['a', 'b']);
    expect(runs).toBe(2);
  });

  it('frees the slot after settle so a later call runs fresh', async () => {
    const sf = createKeyedSingleFlight<number>();
    let runs = 0;
    const fn = async (): Promise<number> => { runs++; return runs; };
    expect(await sf.run('k', fn)).toBe(1);
    expect(await sf.run('k', fn)).toBe(2); // not coalesced — first already settled
    expect(runs).toBe(2);
  });

  it('frees the slot even when the run rejects', async () => {
    const sf = createKeyedSingleFlight<number>();
    const boom = jest.fn<() => Promise<number>>().mockRejectedValueOnce(new Error('x')).mockResolvedValue(7);
    await expect(sf.run('k', boom)).rejects.toThrow('x');
    expect(sf.inFlightCount()).toBe(0);
    await expect(sf.run('k', boom)).resolves.toBe(7); // not wedged shut
  });
});

describe('createKeyedSingleFlight.runFresh (post-mutation freshness)', () => {
  it('behaves like run when nothing is in flight', async () => {
    const sf = createKeyedSingleFlight<number>();
    let runs = 0;
    const fn = async (): Promise<number> => { runs++; return runs; };
    await expect(sf.runFresh('k', fn)).resolves.toBe(1);
    expect(runs).toBe(1);
  });

  it('joining mid-flight starts a SECOND run after the first settles (result from the fresh run)', async () => {
    const sf = createKeyedSingleFlight<number>();
    let runs = 0;
    let resolveFirst!: (v: number) => void;
    const fn = (): Promise<number> => {
      runs++;
      if (runs === 1) return new Promise<number>((r) => { resolveFirst = r; });
      return Promise.resolve(200); // the post-mutation state
    };

    const stale = sf.run('k', fn);         // pre-mutation load in flight
    const fresh = sf.runFresh('k', fn);    // mutation committed; needs a fresh run
    expect(runs).toBe(1);                  // follow-up hasn't started yet

    resolveFirst(100);
    await expect(stale).resolves.toBe(100);
    await expect(fresh).resolves.toBe(200); // saw the fresh run, not the stale one
    expect(runs).toBe(2);                   // exactly one follow-up
  });

  it('concurrent runFresh callers share ONE follow-up run', async () => {
    const sf = createKeyedSingleFlight<number>();
    let runs = 0;
    let resolveFirst!: (v: number) => void;
    const fn = (): Promise<number> => {
      runs++;
      if (runs === 1) return new Promise<number>((r) => { resolveFirst = r; });
      return Promise.resolve(runs);
    };

    void sf.run('k', fn);
    const a = sf.runFresh('k', fn);
    const b = sf.runFresh('k', fn);
    const c = sf.runFresh('k', fn);
    resolveFirst(1);
    await expect(Promise.all([a, b, c])).resolves.toEqual([2, 2, 2]);
    expect(runs).toBe(2); // one original + one shared follow-up, not four
  });

  it('starts the follow-up even when the in-flight run rejects', async () => {
    const sf = createKeyedSingleFlight<number>();
    let rejectFirst!: (e: Error) => void;
    const fn = jest.fn<() => Promise<number>>()
      .mockImplementationOnce(() => new Promise<number>((_r, rej) => { rejectFirst = rej; }))
      .mockResolvedValue(9);

    const stale = sf.run('k', fn);
    stale.catch(() => { /* observed below via rejects */ });
    const fresh = sf.runFresh('k', fn);
    rejectFirst(new Error('engine died'));
    await expect(stale).rejects.toThrow('engine died');
    await expect(fresh).resolves.toBe(9); // freshness is about start time, not the predecessor's outcome
  });
});
