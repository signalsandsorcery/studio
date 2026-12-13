/**
 * S-555 r2: on the core, the plugin scan cache never races the first scan. Its own plain plugin.scan (60 s) used to
 * join the core's first walk, time out app-side and leave the cache empty. Now: running → it waits for the first
 * scan and serves that list; pending (armed, not started) → it does not ask (that would start the walk), and serves
 * the empty list without caching it; settled → it asks with the long bound. The legacy engine's calls are unchanged. The
 * engine is mocked; nothing connects.
 */

const scanPlugins = jest.fn();
const getUnsupportedPlugins = jest.fn(async () => ({ ok: true, data: [] }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ scanPlugins, getUnsupportedPlugins })),
}));

import {
  CORE_FIRST_SCAN_TIMEOUT_MS,
  _resetCoreFirstScanForTests,
  armCoreFirstScan,
  coreFirstScanPhase,
  runCoreFirstScan,
  type CoreFirstScanDeps,
  type ScanReply,
} from '../core-first-scan';
import { PluginScanCacheServiceImpl } from '../plugin-scan-cache';
import { CORE_PROFILE, setActiveEngineProfile } from '../engine-profile';

function plugin(name: string): Record<string, unknown> {
  return { pluginId: `VST3-${name}-1-2`, name, manufacturer: 'Acme', type: 'vst3', category: 'Instrument', numInputs: 0, numOutputs: 2, isSynth: true };
}

function firstScanDeps(cache: PluginScanCacheServiceImpl, scan: CoreFirstScanDeps['scan']): CoreFirstScanDeps {
  return {
    canScan: () => true,
    scan,
    populate: (d) => cache.populateFromScanResult(d as never),
    toast: () => undefined,
    view: () => undefined,
    log: () => undefined,
    warn: () => undefined,
  };
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('S-555 r2: the plugin scan cache and the core first scan', () => {
  const warn = jest.spyOn(console, 'warn');
  beforeEach(() => {
    scanPlugins.mockReset();
    warn.mockImplementation(() => undefined);
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
  });
  afterAll(() => {
    warn.mockRestore();
    _resetCoreFirstScanForTests();
  });

  it('core, first scan pending: a plain read does not ask (it would start the walk) and is not cached', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    expect(coreFirstScanPhase()).toBe('pending');
    const cache = new PluginScanCacheServiceImpl();
    expect(await cache.getAvailableInstruments()).toEqual([]);
    expect(await cache.isInstrumentAvailable('VST3-A-1-2')).toBe(false);
    expect(scanPlugins).not.toHaveBeenCalled();
    expect(cache.isCacheValid).toBe(false);
  });

  it('S-591A: a pending first scan keeps a list the cache already filled (stale, uncached); it never empties it', async () => {
    expect(coreFirstScanPhase()).toBe('pending');
    const cache = new PluginScanCacheServiceImpl();
    cache.populateFromScanResult([plugin('Kept')] as never);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000); // past the 10 min cache TTL
    try {
      expect(cache.isCacheValid).toBe(false);
      expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['Kept']);
      expect(scanPlugins).not.toHaveBeenCalled();
      expect(cache.isCacheValid).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('core, first scan pending: a rescan the user asked for goes out with the long bound', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    scanPlugins.mockResolvedValue({ ok: true, data: [plugin('A')] });
    const cache = new PluginScanCacheServiceImpl();
    await cache.refresh({ clearBlacklist: true });
    expect(scanPlugins.mock.calls).toEqual([[{ rescan: true, clearBlacklist: true, timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]]);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A']);
  });

  it('core, first scan running: a read waits for it and serves its list, never its own plugin.scan', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const cache = new PluginScanCacheServiceImpl();
    let answer: (r: ScanReply) => void = () => undefined;
    const run = runCoreFirstScan(firstScanDeps(cache, () => new Promise<ScanReply>((r) => (answer = r))));
    expect(coreFirstScanPhase()).toBe('running');
    let read: string[] | null = null;
    const pending = cache.getAvailableInstruments().then((l) => (read = l.map((i) => i.name)));
    await tick();
    expect(read).toBeNull(); // still waiting on the walk, no 60 s timeout of its own
    answer({ ok: true, data: [plugin('Serum'), plugin('Diva')] });
    expect(await run).toBe('known');
    await pending;
    expect(read).toEqual(['Diva', 'Serum']);
    expect(scanPlugins).not.toHaveBeenCalled();
    expect(coreFirstScanPhase()).toBe('settled');
  });

  it('core, first scan running: a refresh goes out after it, with the long bound', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const cache = new PluginScanCacheServiceImpl();
    let answer: (r: ScanReply) => void = () => undefined;
    const run = runCoreFirstScan(firstScanDeps(cache, () => new Promise<ScanReply>((r) => (answer = r))));
    scanPlugins.mockResolvedValue({ ok: true, data: [plugin('A'), plugin('B')] });
    const refreshed = cache.refresh();
    await tick();
    expect(scanPlugins).not.toHaveBeenCalled();
    answer({ ok: true, data: [plugin('A')] });
    await run;
    await refreshed;
    expect(scanPlugins.mock.calls).toEqual([[{ rescan: true, clearBlacklist: false, timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]]);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A', 'B']);
  });

  it('core, first scan settled with no list: a plain read asks the record, with the long bound', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const cache = new PluginScanCacheServiceImpl();
    const deps = firstScanDeps(cache, async () => ({ ok: false, error: 'timeout', errorCode: 'RPC_TIMEOUT' }));
    expect(await runCoreFirstScan(deps)).toBe('failed');
    expect(coreFirstScanPhase()).toBe('settled');
    (cache as unknown as { lastScanTime: number }).lastScanTime = 0; // make the core cache stale
    scanPlugins.mockResolvedValue({ ok: true, data: [plugin('A')] });
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A']);
    expect(scanPlugins.mock.calls).toEqual([[{ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]]);
  });

  it('a new connect (re-arm) is a new core start: pending again', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const cache = new PluginScanCacheServiceImpl();
    await runCoreFirstScan(firstScanDeps(cache, async () => ({ ok: true, data: [plugin('A')] })));
    expect(coreFirstScanPhase()).toBe('settled');
    const disarm = armCoreFirstScan(async () => 'x', () => false, 60_000);
    expect(coreFirstScanPhase()).toBe('pending');
    disarm();
  });
});
