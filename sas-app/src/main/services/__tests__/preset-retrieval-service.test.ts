/**
 * PresetRetrievalService coverage — the semantic-first orchestration contract:
 * best-effort (every failure → null, never throw), query-vector caching,
 * legacy name-based exclude translation, model-match guard, flag + probe
 * weighting helpers.
 */
import {
  PresetRetrievalService,
  probeWeightsForPitches,
  semanticPatchesEnabled,
} from '../preset-retrieval-service';
import type { PatchIndexService, RankedPatch } from '../patch-index-service';
import type { EmbedTextResponse } from '../../../shared/types/gateway-client.types';

function makeRow(id: string, name: string): RankedPatch['row'] {
  return { idx: 0, sha256: 'x', id, name, category: 'Basses', source: 'factory', author: '', obs: {} };
}

interface FakeIndexOptions {
  available?: number;
  model?: string | null;
  picks?: Array<{ id: string; name: string } | null>;
  stateFor?: (id: string) => string | null;
}

function makeFakeIndex(options: FakeIndexOptions = {}): {
  index: PatchIndexService;
  calls: { sampleExcludes: Array<Set<string>>; probeWeights: Array<Record<string, number> | undefined> };
} {
  const picks = [...(options.picks ?? [{ id: 'p1', name: 'Patch One' }])];
  const calls = {
    sampleExcludes: [] as Array<Set<string>>,
    probeWeights: [] as Array<Record<string, number> | undefined>,
  };
  const index = {
    initialize: async (): Promise<void> => undefined,
    getStatus: () => ({
      packLoaded: true,
      packPatchCount: 10,
      availablePatchCount: options.available ?? 5,
      model: options.model === undefined ? 'test-model' : options.model,
    }),
    sampleForShuffle: (_vec: Float32Array, opts: { excludeIds?: ReadonlySet<string>; probeWeights?: Record<string, number> }): RankedPatch | null => {
      calls.sampleExcludes.push(new Set(opts.excludeIds ?? []));
      calls.probeWeights.push(opts.probeWeights);
      const next = picks.shift() ?? null;
      return next ? { row: makeRow(next.id, next.name), score: 0.9, bestProbe: 'riff-v1' } : null;
    },
    getPatchState: async (row: { id: string }): Promise<string | null> =>
      options.stateFor ? options.stateFor(row.id) : `state-${row.id}`,
  } as unknown as PatchIndexService;
  return { index, calls };
}

function makeEmbed(model = 'test-model'): {
  embed: (texts: string[]) => Promise<EmbedTextResponse>;
  count: () => number;
} {
  let n = 0;
  return {
    embed: async (texts: string[]): Promise<EmbedTextResponse> => {
      n += 1;
      return { model, dims: 4, vectors: texts.map(() => [1, 0, 0, 0]) };
    },
    count: () => n,
  };
}

const baseRequest = {
  trackKey: 'proj:track1',
  description: 'hollow standup bass',
  pitches: [30, 34, 38],
  excludeNames: [] as string[],
};

describe('semanticPatchesEnabled', () => {
  const original = process.env.SAS_SEMANTIC_PATCHES;
  afterEach(() => {
    if (original === undefined) delete process.env.SAS_SEMANTIC_PATCHES;
    else process.env.SAS_SEMANTIC_PATCHES = original;
  });

  it('is default-ON with SAS_SEMANTIC_PATCHES=0 as the kill switch', () => {
    delete process.env.SAS_SEMANTIC_PATCHES;
    expect(semanticPatchesEnabled()).toBe(true);
    process.env.SAS_SEMANTIC_PATCHES = '1';
    expect(semanticPatchesEnabled()).toBe(true);
    process.env.SAS_SEMANTIC_PATCHES = '0';
    expect(semanticPatchesEnabled()).toBe(false);
  });
});

describe('probeWeightsForPitches', () => {
  it('weights low parts toward bass probes', () => {
    const w = probeWeightsForPitches([28, 36, 43]);
    expect(w?.['bass-riff-v1']).toBe(1);
    expect(w?.['mid-phrase-v1']).toBeLessThan(1);
  });

  it('weights high parts toward mid/pad probes', () => {
    const w = probeWeightsForPitches([60, 67, 72]);
    expect(w?.['mid-phrase-v1']).toBe(1);
    expect(w?.['bass-riff-v1']).toBeLessThan(1);
  });

  it('applies no bias for wide or unknown ranges (open retrieval)', () => {
    expect(probeWeightsForPitches([30, 72])).toBeUndefined();
    expect(probeWeightsForPitches([])).toBeUndefined();
  });
});

describe('PresetRetrievalService.getSemanticPreset', () => {
  it('returns an applyable preset on the happy path', async () => {
    const { index } = makeFakeIndex();
    const { embed } = makeEmbed();
    const service = new PresetRetrievalService({ embed, getIndex: () => index });

    const preset = await service.getSemanticPreset(baseRequest);
    expect(preset).toEqual({
      name: 'Patch One',
      category: 'Basses',
      state: 'state-p1',
      patchId: 'p1',
    });
  });

  it('returns null for an empty description without embedding', async () => {
    const { index } = makeFakeIndex();
    const { embed, count } = makeEmbed();
    const service = new PresetRetrievalService({ embed, getIndex: () => index });

    expect(await service.getSemanticPreset({ ...baseRequest, description: '  ' })).toBeNull();
    expect(count()).toBe(0);
  });

  it('returns null when no patches are available locally', async () => {
    const { index } = makeFakeIndex({ available: 0 });
    const service = new PresetRetrievalService({ embed: makeEmbed().embed, getIndex: () => index });
    expect(await service.getSemanticPreset(baseRequest)).toBeNull();
  });

  it('caches the query vector per description', async () => {
    const { index } = makeFakeIndex({ picks: [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }] });
    const { embed, count } = makeEmbed();
    const service = new PresetRetrievalService({ embed, getIndex: () => index });

    await service.getSemanticPreset(baseRequest);
    await service.getSemanticPreset(baseRequest);
    expect(count()).toBe(1); // shuffle presses after the first are offline
  });

  it('translates legacy exclude-names into patch-id exclusions', async () => {
    const { index, calls } = makeFakeIndex({
      picks: [{ id: 'p1', name: 'Patch One' }, { id: 'p2', name: 'Patch Two' }],
    });
    const service = new PresetRetrievalService({ embed: makeEmbed().embed, getIndex: () => index });

    const first = await service.getSemanticPreset(baseRequest);
    expect(first?.name).toBe('Patch One');
    const second = await service.getSemanticPreset({
      ...baseRequest,
      excludeNames: ['Patch One'],
    });
    expect(second?.name).toBe('Patch Two');
    expect([...calls.sampleExcludes[1]]).toEqual(['p1']);
  });

  it('passes register-derived probe weights through to ranking', async () => {
    const { index, calls } = makeFakeIndex();
    const service = new PresetRetrievalService({ embed: makeEmbed().embed, getIndex: () => index });
    await service.getSemanticPreset(baseRequest); // low pitches
    expect(calls.probeWeights[0]?.['bass-riff-v1']).toBe(1);
  });

  it('never throws: embed failures fall back to null', async () => {
    const { index } = makeFakeIndex();
    const service = new PresetRetrievalService({
      embed: async () => {
        throw new Error('offline');
      },
      getIndex: () => index,
    });
    expect(await service.getSemanticPreset(baseRequest)).toBeNull();
  });

  it('refuses vectors from a different model than the index pack', async () => {
    const { index } = makeFakeIndex({ model: 'index-model-zzz' });
    const service = new PresetRetrievalService({
      embed: makeEmbed('other-model+text-fp32-onnx').embed,
      getIndex: () => index,
    });
    expect(await service.getSemanticPreset(baseRequest)).toBeNull();
  });

  it('accepts the gateway model-id suffix convention', async () => {
    const { index } = makeFakeIndex({ model: 'laion/larger_clap_music_and_speech' });
    const service = new PresetRetrievalService({
      embed: makeEmbed('laion/larger_clap_music_and_speech+text-fp32-onnx').embed,
      getIndex: () => index,
    });
    expect(await service.getSemanticPreset(baseRequest)).not.toBeNull();
  });

  it('returns null when the local fxp cannot be resolved to a state', async () => {
    const { index } = makeFakeIndex({ stateFor: () => null });
    const service = new PresetRetrievalService({ embed: makeEmbed().embed, getIndex: () => index });
    expect(await service.getSemanticPreset(baseRequest)).toBeNull();
  });
});

/**
 * Batched prewarm — the ensemble plugin gives every voice its own
 * description (`"<prompt> — <voice label>"`), so the per-voice
 * `getSemanticPreset` calls each missed the cache and each paid a separate
 * embed round-trip, serialized behind the per-plugin lock. One batched call
 * replaces N. Best-effort: failure must leave the old per-voice path intact.
 */
describe('prewarmQueryVectors', () => {
  const descriptions = ['pad — high florid line', 'pad — inner voice', 'pad — bass line'];

  it('embeds every description in a single call', async () => {
    const { index } = makeFakeIndex();
    const embed = makeEmbed();
    const service = new PresetRetrievalService({ embed: embed.embed, getIndex: () => index });

    await service.prewarmQueryVectors(descriptions);

    expect(embed.count()).toBe(1);
  });

  it('leaves the subsequent per-voice lookups offline', async () => {
    const { index } = makeFakeIndex({
      picks: [
        { id: 'p1', name: 'One' },
        { id: 'p2', name: 'Two' },
        { id: 'p3', name: 'Three' },
      ],
    });
    const embed = makeEmbed();
    const service = new PresetRetrievalService({ embed: embed.embed, getIndex: () => index });

    await service.prewarmQueryVectors(descriptions);
    for (const description of descriptions) {
      await service.getSemanticPreset({ ...baseRequest, description });
    }

    // Still just the one batched call — no per-voice embeds.
    expect(embed.count()).toBe(1);
  });

  it('de-duplicates and skips descriptions already cached', async () => {
    const { index } = makeFakeIndex();
    const embed = makeEmbed();
    const service = new PresetRetrievalService({ embed: embed.embed, getIndex: () => index });

    await service.prewarmQueryVectors(['a', 'a', 'b', '  ', 'b']);
    await service.prewarmQueryVectors(['a', 'b']); // both warm — no second call

    expect(embed.count()).toBe(1);
  });

  it('skips the round-trip when there is nothing to batch', async () => {
    const { index } = makeFakeIndex();
    const embed = makeEmbed();
    const service = new PresetRetrievalService({ embed: embed.embed, getIndex: () => index });

    await service.prewarmQueryVectors(['only one']);

    expect(embed.count()).toBe(0);
  });

  it('swallows embed failures and lets each voice embed for itself', async () => {
    const { index } = makeFakeIndex();
    let calls = 0;
    const embed = async (texts: string[]): Promise<EmbedTextResponse> => {
      calls += 1;
      if (calls === 1) throw new Error('gateway down');
      return { model: 'test-model', dims: 4, vectors: texts.map(() => [1, 0, 0, 0]) };
    };
    const service = new PresetRetrievalService({ embed, getIndex: () => index });

    await expect(service.prewarmQueryVectors(descriptions)).resolves.toBeUndefined();

    const preset = await service.getSemanticPreset({ ...baseRequest, description: descriptions[0] });
    expect(preset).not.toBeNull();
  });

  it('does not cache vectors from a mismatched embed model', async () => {
    const { index } = makeFakeIndex({ model: 'pack-model' });
    const embed = makeEmbed('other-model');
    const service = new PresetRetrievalService({ embed: embed.embed, getIndex: () => index });

    await service.prewarmQueryVectors(descriptions);

    // Nothing cached ⇒ the real path re-embeds and applies its own guard.
    expect(await service.getSemanticPreset({ ...baseRequest, description: descriptions[0] })).toBeNull();
  });
});
