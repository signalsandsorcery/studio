/**
 * Embed circuit-breaker contract for PresetRetrievalService.
 *
 * The embed hop is the only network call on the semantic preset path and it
 * does NOT fail fast — `gateway-client.embedText` gives it a 4s
 * `AbortSignal.timeout`, so an unreachable gateway costs the full budget on
 * every attempt. The positive `queryVecCache` only records successes, so
 * before the breaker every shuffle press re-paid that 4s before falling back
 * to the legacy random pick. Measured live 2026-08-09: two consecutive bass
 * shuffles at 4707ms and 6825ms against a ~70ms actual `plugin.setState`.
 *
 * The breaker is structural — it counts consecutive failures and never
 * inspects the error text.
 */
import { PresetRetrievalService } from '../preset-retrieval-service';
import type { PatchIndexService, RankedPatch } from '../patch-index-service';
import type { EmbedTextResponse } from '../../../shared/types/gateway-client.types';

function makeRow(id: string, name: string): RankedPatch['row'] {
  return { idx: 0, sha256: 'x', id, name, category: 'Basses', source: 'factory', author: '', obs: {} };
}

function makeFakeIndex(): PatchIndexService {
  return {
    initialize: async (): Promise<void> => undefined,
    getStatus: () => ({
      packLoaded: true,
      packPatchCount: 10,
      availablePatchCount: 5,
      model: 'test-model',
    }),
    sampleForShuffle: (): RankedPatch | null => ({
      row: makeRow('p1', 'Patch One'),
      score: 0.9,
      bestProbe: 'riff-v1',
    }),
    getPatchState: async (): Promise<string | null> => 'state-p1',
  } as unknown as PatchIndexService;
}

/** Embed stub that fails `failures` times, then succeeds. Counts every call. */
function makeFlakyEmbed(failures: number): {
  embed: (texts: string[]) => Promise<EmbedTextResponse>;
  count: () => number;
} {
  let n = 0;
  let remaining = failures;
  return {
    embed: async (texts: string[]): Promise<EmbedTextResponse> => {
      n += 1;
      if (remaining > 0) {
        remaining -= 1;
        // Shape of a real gateway timeout; the breaker must not care.
        throw new Error('The operation was aborted due to timeout');
      }
      return { model: 'test-model', dims: 4, vectors: texts.map(() => [1, 0, 0, 0]) };
    },
    count: () => n,
  };
}

const baseRequest = {
  trackKey: 'proj:track1',
  pitches: [30, 34, 38],
  excludeNames: [] as string[],
};

/** Distinct descriptions so the positive vector cache never masks the breaker. */
function requestFor(n: number): typeof baseRequest & { description: string } {
  return { ...baseRequest, description: `hollow standup bass ${n}` };
}

describe('PresetRetrievalService embed circuit breaker', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] });
    jest.setSystemTime(new Date('2026-08-09T12:00:00Z'));
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    warnSpy.mockRestore();
  });

  it('stops calling embed after a failure instead of re-paying the timeout per shuffle', async () => {
    const embed = makeFlakyEmbed(Number.MAX_SAFE_INTEGER);
    const service = new PresetRetrievalService({
      embed: embed.embed,
      getIndex: () => makeFakeIndex(),
    });

    // First press pays the hop and trips the breaker.
    await expect(service.getSemanticPreset(requestFor(1))).resolves.toBeNull();
    expect(embed.count()).toBe(1);

    // The next ten presses must not touch the network at all — this is the
    // whole point: 4s → 0ms per shuffle while the gateway is down.
    for (let i = 2; i <= 11; i++) {
      await expect(service.getSemanticPreset(requestFor(i))).resolves.toBeNull();
    }
    expect(embed.count()).toBe(1);
  });

  it('retries once the cooldown expires and serves normally when the gateway recovers', async () => {
    const embed = makeFlakyEmbed(1);
    const service = new PresetRetrievalService({
      embed: embed.embed,
      getIndex: () => makeFakeIndex(),
    });

    await expect(service.getSemanticPreset(requestFor(1))).resolves.toBeNull();
    expect(embed.count()).toBe(1);

    // Still inside the first 30s cooldown — no retry.
    jest.setSystemTime(Date.now() + 29_000);
    await expect(service.getSemanticPreset(requestFor(2))).resolves.toBeNull();
    expect(embed.count()).toBe(1);

    // Past it: the hop is attempted again and now succeeds.
    jest.setSystemTime(Date.now() + 2_000);
    const pick = await service.getSemanticPreset(requestFor(3));
    expect(embed.count()).toBe(2);
    expect(pick).toMatchObject({ name: 'Patch One', patchId: 'p1' });
  });

  it('escalates the cooldown across consecutive failures', async () => {
    const embed = makeFlakyEmbed(Number.MAX_SAFE_INTEGER);
    const service = new PresetRetrievalService({
      embed: embed.embed,
      getIndex: () => makeFakeIndex(),
    });

    await service.getSemanticPreset(requestFor(1)); // fail 1 → 30s
    expect(embed.count()).toBe(1);

    jest.setSystemTime(Date.now() + 31_000);
    await service.getSemanticPreset(requestFor(2)); // fail 2 → 60s
    expect(embed.count()).toBe(2);

    // 31s would have been enough for the first cooldown but not the second.
    jest.setSystemTime(Date.now() + 31_000);
    await service.getSemanticPreset(requestFor(3));
    expect(embed.count()).toBe(2);

    jest.setSystemTime(Date.now() + 30_000);
    await service.getSemanticPreset(requestFor(4)); // 61s total → retried
    expect(embed.count()).toBe(3);
  });

  it('a success resets the escalation so a later blip starts at the short cooldown', async () => {
    let shouldFail = true;
    let calls = 0;
    const service = new PresetRetrievalService({
      embed: async (texts: string[]): Promise<EmbedTextResponse> => {
        calls += 1;
        if (shouldFail) {
          throw new Error('The operation was aborted due to timeout');
        }
        return { model: 'test-model', dims: 4, vectors: texts.map(() => [1, 0, 0, 0]) };
      },
      getIndex: () => makeFakeIndex(),
    });

    await service.getSemanticPreset(requestFor(1)); // fail → 30s
    jest.setSystemTime(Date.now() + 31_000);
    shouldFail = false;
    await service.getSemanticPreset(requestFor(2)); // success → breaker closed
    expect(calls).toBe(2);

    shouldFail = true;
    await service.getSemanticPreset(requestFor(3)); // fail again
    expect(calls).toBe(3);

    // Back to the FIRST rung (30s), not wherever the earlier run left off.
    jest.setSystemTime(Date.now() + 31_000);
    shouldFail = false;
    await service.getSemanticPreset(requestFor(4));
    expect(calls).toBe(4);
  });

  it('caps an outage at one extra timeout when a prewarm batch fails', async () => {
    const embed = makeFlakyEmbed(Number.MAX_SAFE_INTEGER);
    const service = new PresetRetrievalService({
      embed: embed.embed,
      getIndex: () => makeFakeIndex(),
    });

    // A batch failure does NOT trip the breaker on its own — the batch has
    // failure modes a single-text embed survives, so each voice keeps its
    // right to try (see prewarmQueryVectors' contract).
    await service.prewarmQueryVectors(['voice a', 'voice b', 'voice c']);
    expect(embed.count()).toBe(1);

    // The first per-voice attempt exercises that right, fails, and trips.
    await expect(service.getSemanticPreset(requestFor(1))).resolves.toBeNull();
    expect(embed.count()).toBe(2);

    // Every remaining voice then skips: an outage costs one extra timeout,
    // not one per voice.
    await expect(service.getSemanticPreset(requestFor(2))).resolves.toBeNull();
    await expect(service.getSemanticPreset(requestFor(3))).resolves.toBeNull();
    expect(embed.count()).toBe(2);
  });

  it('skips a prewarm batch entirely while the breaker is open', async () => {
    const embed = makeFlakyEmbed(Number.MAX_SAFE_INTEGER);
    const service = new PresetRetrievalService({
      embed: embed.embed,
      getIndex: () => makeFakeIndex(),
    });

    await expect(service.getSemanticPreset(requestFor(1))).resolves.toBeNull();
    expect(embed.count()).toBe(1);

    await service.prewarmQueryVectors(['voice a', 'voice b', 'voice c']);
    expect(embed.count()).toBe(1);
  });

  it('still never throws — every failure surfaces as the legacy fallback', async () => {
    const service = new PresetRetrievalService({
      embed: async (): Promise<EmbedTextResponse> => {
        throw new Error('boom');
      },
      getIndex: () => makeFakeIndex(),
    });

    await expect(service.getSemanticPreset(requestFor(1))).resolves.toBeNull();
    await expect(service.prewarmQueryVectors(['a', 'b'])).resolves.toBeUndefined();
  });
});

describe('PresetRetrievalService and its index of installed patches', () => {
  const setup = (signedIn: boolean, embed = makeFlakyEmbed(0)): { service: PresetRetrievalService; loads: jest.SpyInstance; embed: typeof embed } => {
    const index = makeFakeIndex();
    return { service: new PresetRetrievalService({ embed: embed.embed, signedIn: async () => signedIn, getIndex: () => index }), loads: jest.spyOn(index, 'initialize'), embed };
  };

  it('is not read, and nothing is asked, while nobody is signed in: by a choice or ahead of one', async () => {
    const { service, loads, embed } = setup(false);
    await expect(service.getSemanticPreset(requestFor(1))).resolves.toBeNull();
    await service.warm();
    expect(loads).not.toHaveBeenCalled();
    expect(embed.count()).toBe(0);
  });

  it('is read ahead of the first choice for a person who is signed in, and a failed read is left to the choice', async () => {
    const { service, loads } = setup(true);
    await service.warm();
    expect(loads).toHaveBeenCalledTimes(1);
    loads.mockRejectedValueOnce(new Error('no pack'));
    await expect(service.warm()).resolves.toBeUndefined();
    await expect(service.getSemanticPreset(requestFor(1))).resolves.toMatchObject({ patchId: 'p1' });
  });

  it('still serves a description that is already known after the person signed out', async () => {
    let signedIn = true;
    const service = new PresetRetrievalService({ embed: makeFlakyEmbed(0).embed, signedIn: async () => signedIn, getIndex: () => makeFakeIndex() });
    await service.getSemanticPreset(requestFor(1));
    signedIn = false;
    await expect(service.getSemanticPreset(requestFor(1))).resolves.toMatchObject({ patchId: 'p1' });
  });
});
