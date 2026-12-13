/**
 * Tests for rack-instrument-guard — structural detection of instrument
 * plugins already present in a track's rack.
 *
 * Regression context (2026-08-31, sci-trance): engine.loadPlugin() always
 * inserts, so reused default-Surge tracks gained one zombie Surge XT per
 * project reopen. Long-frozen tracks accumulated six of them behind the
 * disabled chain; after an instrument swap the stack replaced the real
 * instrument's audio with silence while the Level Meter (upstream of the
 * zombies) kept metering.
 */

import { describe, it, expect, jest } from '@jest/globals';
import type { PluginInfo } from '../../../audio-engine/bridge-interface';
import {
  findRackInstruments,
  isScannedInstrumentId,
  removeExtraRackInstruments,
  scanCacheInstrumentClassifier,
  type InstrumentClassifier,
  type PluginListSource,
  type RackInstrumentSweepTarget,
} from '../rack-instrument-guard';

jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn<(id: string) => Promise<unknown>>().mockImplementation(
      async (id: string) => (id === 'VST3-Vital-9d2e5acd-6e1cebf4' ? { name: 'Vital' } : undefined)
    ),
    getInstrumentByName: jest.fn<(name: string) => Promise<unknown>>().mockImplementation(
      async (name: string) => (name === 'Surge XT' ? { name: 'Surge XT' } : undefined)
    ),
  },
}));

const plugin = (
  index: number,
  name: string,
  type: PluginInfo['type'] = 'vst3',
  extra: Partial<PluginInfo> = {}
): PluginInfo => ({
  index,
  name,
  type,
  pluginId: `itemid-${index}`,
  enabled: true,
  hasState: true,
  ...extra,
});

const engineWith = (result: { ok: boolean; data?: PluginInfo[]; error?: string }): PluginListSource => ({
  getPluginList: jest.fn<PluginListSource['getPluginList']>().mockResolvedValue(result),
});

const nameClassifier =
  (instrumentNames: string[]): InstrumentClassifier =>
  async (p): Promise<boolean> =>
    p.type !== 'internal' && instrumentNames.includes(p.name);

describe('findRackInstruments', () => {
  it('finds every classified instrument in rack order, preserving index/enabled', async () => {
    // The exact corrupted rack shape from the sci-trance regression:
    // real instrument at 0, meter at 1, six zombies at 2..7, V&P at 8.
    const rack: PluginInfo[] = [
      plugin(0, 'Vital', 'vst3', { identifier: 'VST3-Vital-9d2e5acd-6e1cebf4' }),
      plugin(1, 'Level Meter', 'internal'),
      ...[2, 3, 4, 5, 6, 7].map((i) => plugin(i, 'Surge XT', 'vst3', { enabled: false })),
      plugin(8, 'Volume & Pan Plugin', 'internal'),
    ];
    const found = await findRackInstruments(engineWith({ ok: true, data: rack }), 't1', nameClassifier(['Vital', 'Surge XT']));
    expect(found.map((f) => f.index)).toEqual([0, 2, 3, 4, 5, 6, 7]);
    expect(found[0]).toMatchObject({ index: 0, name: 'Vital', enabled: true });
    expect(found[1]).toMatchObject({ index: 2, name: 'Surge XT', enabled: false });
  });

  it('does not classify external FX or internal utilities as instruments', async () => {
    const rack: PluginInfo[] = [
      plugin(0, 'Diva'),
      plugin(1, 'Level Meter', 'internal'),
      plugin(2, 'CHOWTapeModel'),
      plugin(3, 'Volume & Pan Plugin', 'internal'),
    ];
    const found = await findRackInstruments(engineWith({ ok: true, data: rack }), 't1', nameClassifier(['Diva']));
    expect(found).toEqual([expect.objectContaining({ index: 0, name: 'Diva' })]);
  });

  it('returns [] when the rack cannot be read (not ok / missing data / throw)', async () => {
    const classifier = nameClassifier(['Surge XT']);
    expect(await findRackInstruments(engineWith({ ok: false, error: 'nope' }), 't1', classifier)).toEqual([]);
    expect(await findRackInstruments(engineWith({ ok: true }), 't1', classifier)).toEqual([]);
    const throwing: PluginListSource = {
      getPluginList: jest.fn<PluginListSource['getPluginList']>().mockRejectedValue(new Error('engine gone')),
    };
    expect(await findRackInstruments(throwing, 't1', classifier)).toEqual([]);
  });

  it('treats a throwing classifier as not-an-instrument instead of failing the caller', async () => {
    const rack: PluginInfo[] = [plugin(0, 'Surge XT'), plugin(1, 'Diva')];
    const flaky: InstrumentClassifier = async (p): Promise<boolean> => {
      if (p.name === 'Surge XT') throw new Error('scan cache unreadable');
      return p.name === 'Diva';
    };
    const found = await findRackInstruments(engineWith({ ok: true, data: rack }), 't1', flaky);
    expect(found).toEqual([expect.objectContaining({ index: 1, name: 'Diva' })]);
  });
});

describe('scanCacheInstrumentClassifier', () => {
  it('rejects internal plugins without consulting the scan cache', async () => {
    expect(await scanCacheInstrumentClassifier(plugin(1, 'Level Meter', 'internal'))).toBe(false);
  });

  it('classifies by stable identifier when the scan cache knows it', async () => {
    expect(
      await scanCacheInstrumentClassifier(
        plugin(0, 'Renamed Instance', 'vst3', { identifier: 'VST3-Vital-9d2e5acd-6e1cebf4' })
      )
    ).toBe(true);
  });

  it('falls back to exact-name lookup when there is no identifier', async () => {
    expect(await scanCacheInstrumentClassifier(plugin(2, 'Surge XT'))).toBe(true);
  });

  it('rejects plugins the scan cache does not recognise as instruments', async () => {
    expect(await scanCacheInstrumentClassifier(plugin(2, 'CHOWTapeModel'))).toBe(false);
  });
});

describe('removeExtraRackInstruments (one instrument per track)', () => {
  // Regression (2026-09-04, synth-1788546062089): a plugin.load the transport
  // timed out on still landed, the retry landed too, and the EMPTY Kontakt 8
  // duplicate downstream silenced the patched one. After a load, every
  // instrument except the requested slot is a zombie.
  type RemoveFn = (trackId: string, index: number) => Promise<{ ok: boolean; error?: string }>;
  const sweepTarget = (
    data: PluginInfo[] | undefined,
    removeOk = true,
    listOk = true
  ): RackInstrumentSweepTarget & { removePlugin: jest.Mock<RemoveFn> } => ({
    getPluginList: jest
      .fn<PluginListSource['getPluginList']>()
      .mockResolvedValue(listOk ? { ok: true, data } : { ok: false, error: 'no track' }),
    removePlugin: jest.fn<RemoveFn>().mockResolvedValue({ ok: removeOk }),
  });
  const INSTRUMENTS = ['Kontakt 8', 'Vital', 'Surge XT'];

  it('removes every instrument except keepIndex, highest index first, leaving FX and internals', async () => {
    const engine = sweepTarget([
      plugin(0, 'Kontakt 8', 'vst3', { pluginId: 'k-retry' }),
      plugin(1, 'Kontakt 8', 'vst3', { pluginId: 'k-orphan' }),
      plugin(2, 'Level Meter', 'internal'),
      plugin(3, 'CHOWTapeModel', 'vst3'),
      plugin(4, 'Surge XT', 'vst3', { pluginId: 'surge-zombie' }),
      plugin(5, 'Volume & Pan Plugin', 'internal'),
    ]);

    const result = await removeExtraRackInstruments(engine, 't1', 0, {}, nameClassifier(INSTRUMENTS));

    expect(engine.removePlugin.mock.calls).toEqual([
      ['t1', 4],
      ['t1', 1],
    ]);
    expect(result.removed.map((r) => r.index)).toEqual([4, 1]);
    expect(result.failed).toEqual([]);
  });

  it('keeps the instrument at keepIndex even when it is not slot 0', async () => {
    const engine = sweepTarget([
      plugin(0, 'Vital', 'vst3', { pluginId: 'a' }),
      plugin(1, 'Level Meter', 'internal'),
      plugin(2, 'Vital', 'vst3', { pluginId: 'b' }),
    ]);

    await removeExtraRackInstruments(engine, 't1', 2, {}, nameClassifier(INSTRUMENTS));

    expect(engine.removePlugin.mock.calls).toEqual([['t1', 0]]);
  });

  it('with preExistingInstanceIds sweeps only NEW instances and leaves id-less entries alone', async () => {
    const engine = sweepTarget([
      plugin(0, 'Vital', 'vst3', { pluginId: 'new-kept' }),
      plugin(1, 'Vital', 'vst3', { pluginId: 'old-b' }), // pre-existing: pre-load sweep owns it
      plugin(2, 'Vital', 'vst3', { pluginId: '' }), // unidentifiable: left alone
      plugin(3, 'Vital', 'vst3', { pluginId: 'new-orphan' }),
      plugin(4, 'Volume & Pan Plugin', 'internal'),
    ]);

    const result = await removeExtraRackInstruments(
      engine,
      't1',
      0,
      { preExistingInstanceIds: new Set(['old-b']) },
      nameClassifier(INSTRUMENTS)
    );

    expect(engine.removePlugin.mock.calls).toEqual([['t1', 3]]);
    expect(result.removed.map((r) => r.index)).toEqual([3]);
  });

  it('reports a failed removal instead of throwing', async () => {
    const engine = sweepTarget(
      [plugin(0, 'Vital', 'vst3', { pluginId: 'a' }), plugin(1, 'Vital', 'vst3', { pluginId: 'b' })],
      false
    );

    const result = await removeExtraRackInstruments(engine, 't1', 0, {}, nameClassifier(INSTRUMENTS));

    expect(result.removed).toEqual([]);
    expect(result.failed.map((r) => r.index)).toEqual([1]);
  });

  it('sweeps nothing when the rack cannot be read', async () => {
    const engine = sweepTarget(undefined, true, false);

    const result = await removeExtraRackInstruments(engine, 't1', 0, {}, nameClassifier(INSTRUMENTS));

    expect(engine.removePlugin).not.toHaveBeenCalled();
    expect(result).toEqual({ removed: [], failed: [] });
  });

  it('never classifies internal plugins as instruments, whatever the classifier says', async () => {
    const engine = sweepTarget([
      plugin(0, 'Vital', 'vst3', { pluginId: 'a' }),
      plugin(1, 'Sampler', 'internal'),
    ]);

    await removeExtraRackInstruments(engine, 't1', 0, {}, async (p) => p.type !== 'internal');

    expect(engine.removePlugin).not.toHaveBeenCalled();
  });
});

describe('isScannedInstrumentId', () => {
  it('recognises a scanned instrument by stable identifier', async () => {
    await expect(isScannedInstrumentId('VST3-Vital-9d2e5acd-6e1cebf4')).resolves.toBe(true);
  });

  it('falls back to exact-name lookup', async () => {
    await expect(isScannedInstrumentId('Surge XT')).resolves.toBe(true);
  });

  it('rejects ids the scan cache does not know as instruments', async () => {
    await expect(isScannedInstrumentId('VST3-ValhallaSupermassive-1234')).resolves.toBe(false);
  });
});
