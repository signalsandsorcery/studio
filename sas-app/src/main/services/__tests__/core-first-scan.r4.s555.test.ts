/**
 * S-555 round 4 (re-read of s555-55f0f4d3): R3-S1 a plain read whose wait on the running first scan ended by an
 * abort goes through the pending rules again (no own plain plugin.scan on the new start); R3-S2 a plain reader never
 * waits on the cache's own long-bound request past CORE_FIRST_SCAN_WAIT_MS; R3-N2 no "interrupted" toast once the
 * app runs another engine. Fake core and mocked engine; nothing connects.
 */

const scanPlugins = jest.fn();
const getUnsupportedPlugins = jest.fn(async () => ({ ok: true, data: [] }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ scanPlugins, getUnsupportedPlugins })),
}));

import {
  CORE_FIRST_SCAN_TIMEOUT_MS,
  PENDING_CAP_MS,
  _resetCoreFirstScanForTests,
  armCoreFirstScan,
  coreFirstScanPhase,
  noteCoreScanProgress,
  runCoreFirstScan,
  type CoreFirstScanDeps,
  type ScanReply,
} from '../core-first-scan';
import { CORE_FIRST_SCAN_WAIT_MS, PluginScanCacheServiceImpl } from '../plugin-scan-cache';
import { CORE_PROFILE, setActiveEngineProfile } from '../engine-profile';

function plugin(name: string): Record<string, unknown> {
  return { pluginId: `VST3-${name}-1-2`, name, manufacturer: 'Acme', type: 'vst3', category: 'Instrument', numInputs: 0, numOutputs: 2, isSynth: true };
}

const never = (): Promise<ScanReply> => new Promise<ScanReply>(() => undefined);
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function deps(over: Partial<CoreFirstScanDeps> = {}): CoreFirstScanDeps & { toasts: Array<{ title: string }> } {
  const toasts: Array<{ title: string }> = [];
  return {
    toasts,
    canScan: () => true,
    scan: () => never(),
    populate: () => undefined,
    toast: (t) => void toasts.push({ title: t.title }),
    view: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    ...over,
  };
}

describe('S-555 r4', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
    scanPlugins.mockReset();
  });
  afterEach(() => {
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
    jest.useRealTimers();
  });

  it('R3-S1: a read waiting on a first scan that is aborted (crash-recovery reopen) does not send its own plain plugin.scan', async () => {
    const cache = new PluginScanCacheServiceImpl();
    void runCoreFirstScan(deps());
    let got: unknown[] | null = null;
    const read = cache.getAvailableInstruments().then((l) => (got = l));
    await flush();
    // the reconnect re-arms while the recovery reopen is in flight (busy): the old run ends, the new start is pending
    armCoreFirstScan(async () => 'x', () => false, 1000, () => true);
    await read;
    expect(got).toEqual([]);
    expect(cache.isCacheValid).toBe(false);
    expect(scanPlugins).not.toHaveBeenCalled();
    expect(coreFirstScanPhase()).toBe('pending');
  });

  it('R3-S1: past the cap, the same read starts the new first scan (with its toast) instead', async () => {
    const cache = new PluginScanCacheServiceImpl();
    void runCoreFirstScan(deps());
    const fresh = deps({ scan: async () => ({ ok: true, data: [plugin('A')] }), populate: (d) => cache.populateFromScanResult(d as never) });
    jest.setSystemTime(Date.now());
    armCoreFirstScan(() => runCoreFirstScan(fresh), () => false, 1000, () => false);
    jest.setSystemTime(Date.now() + PENDING_CAP_MS);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A']);
    expect(scanPlugins).not.toHaveBeenCalled();
  });

  it("R3-S2: concurrent plain readers never wait on the cache's own long request past CORE_FIRST_SCAN_WAIT_MS", async () => {
    const cache = new PluginScanCacheServiceImpl();
    // never armed: past the cap the cache asks itself, on the long bound, and the core walks (no answer yet)
    expect(await cache.getAvailableInstruments()).toEqual([]);
    jest.advanceTimersByTime(PENDING_CAP_MS);
    let answer: (r: unknown) => void = () => undefined;
    scanPlugins.mockImplementation(() => new Promise((r) => (answer = r)));
    const got: unknown[][] = [];
    const a = cache.getAvailableInstruments().then((l) => got.push(l));
    const b = cache.getAvailableInstruments().then((l) => got.push(l));
    await flush();
    expect(scanPlugins.mock.calls).toEqual([[{ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]]);
    jest.advanceTimersByTime(CORE_FIRST_SCAN_WAIT_MS);
    await Promise.all([a, b]);
    expect(got).toEqual([[], []]);
    expect(cache.isCacheValid).toBe(false);
    // the request goes on: when it lands, the cache has the list (no second request meanwhile)
    answer({ ok: true, data: [plugin('A')] });
    await flush();
    expect(scanPlugins).toHaveBeenCalledTimes(1);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A']);
  });

  it('R3-S2: a rescan someone asked for still waits for its answer', async () => {
    const cache = new PluginScanCacheServiceImpl();
    let answer: (r: unknown) => void = () => undefined;
    scanPlugins.mockImplementation(() => new Promise((r) => (answer = r)));
    let done = false;
    const r = cache.refresh().then(() => (done = true));
    await flush();
    jest.advanceTimersByTime(CORE_FIRST_SCAN_WAIT_MS * 2);
    await flush();
    expect(done).toBe(false);
    answer({ ok: true, data: [plugin('A')] });
    await r;
    expect(done).toBe(true);
  });
});

describe('a scan that somebody else asked for', () => {
  const end = (phase: string): Record<string, unknown> => ({ phase, done: 1, total: 1, probed: 1, elapsedMs: 700 });
  const lists = { ok: true, data: [plugin('Lab Synth')] };
  let busy: boolean;
  let cache: PluginScanCacheServiceImpl;
  const names = async (): Promise<string[]> => {
    const read = cache.getAvailableInstruments();
    await flush();
    return (await read).map((i) => i.name);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
    busy = false;
    cache = new PluginScanCacheServiceImpl();
    // no project is open: the first scan stays armed
    armCoreFirstScan(() => runCoreFirstScan(deps({ scan: async () => lists, populate: (d) => cache.populateFromScanResult(d as never) })), () => false, 2000, () => busy);
  });
  afterEach(() => {
    _resetCoreFirstScanForTests();
    jest.useRealTimers();
  });

  it('gives the list at once when it is done, without an open project and without the wait of half a minute', async () => {
    expect(await names()).toEqual([]);
    expect(cache.isCacheValid).toBe(false);
    noteCoreScanProgress(end('done'));
    expect(await names()).toEqual(['Lab Synth']);
    expect(cache.isCacheValid).toBe(true);
    expect(coreFirstScanPhase()).toBe('settled');
  });

  it('waits for a project that is being opened, and then for no more than one look', async () => {
    busy = true;
    noteCoreScanProgress(end('done'));
    expect(coreFirstScanPhase()).toBe('pending');
    busy = false;
    await jest.advanceTimersByTimeAsync(2000);
    expect(coreFirstScanPhase()).toBe('settled');
    expect(await names()).toEqual(['Lab Synth']);
  });

  it.each(['probing', 'cancelled', 'stopped', 'failed', 'refused'])('is not taken for done when it says %s', (phase) => {
    noteCoreScanProgress(end(phase));
    expect(coreFirstScanPhase()).toBe('pending');
  });

  it('of an engine start before says nothing about the next one', async () => {
    busy = true;
    noteCoreScanProgress(end('done'));
    busy = false;
    armCoreFirstScan(async () => 'x', () => false, 2000);
    await jest.advanceTimersByTimeAsync(4000);
    expect(coreFirstScanPhase()).toBe('pending');
    expect(jest.getTimerCount()).toBeGreaterThan(0); // still armed
  });
});
