/**
 * T3 (the trial path): the engine core's first-run plugin scan, and the scan cache keyed by engine kind (a core project
 * never reads the legacy engine's list). The engine is mocked; nothing connects.
 */

const scanPlugins = jest.fn();
const getUnsupportedPlugins = jest.fn(async () => ({ ok: true, data: [] }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ scanPlugins, getUnsupportedPlugins })),
}));
jest.mock('../../toast-helper', () => ({ toast: { warning: jest.fn(), info: jest.fn(), success: jest.fn(), error: jest.fn() } }));

import { CORE_FIRST_SCAN_TIMEOUT_MS, _resetCoreFirstScanForTests, armCoreFirstScan, runCoreFirstScan, type CoreFirstScanDeps, type CoreScanView, type ScanReply } from '../core-first-scan';
import { PluginScanCacheServiceImpl } from '../plugin-scan-cache';
import { CORE_PROFILE, setActiveEngineProfile } from '../engine-profile';

function plugin(name: string, isSynth = true): Record<string, unknown> {
  return { pluginId: `vst3:${name}`, name, manufacturer: 'Acme', type: 'VST3', category: isSynth ? 'Instrument' : 'Fx', numInputs: 0, numOutputs: 2, isSynth };
}

function deps(over: Partial<CoreFirstScanDeps> & { replies?: ScanReply[] } = {}): CoreFirstScanDeps & { calls: unknown[]; toasts: unknown[]; populated: unknown[][]; views: CoreScanView[] } {
  const calls: unknown[] = [];
  const toasts: unknown[] = [];
  const populated: unknown[][] = [];
  const views: CoreScanView[] = [];
  const replies = [...(over.replies ?? [])];
  return {
    calls,
    toasts,
    populated,
    views,
    canScan: () => true,
    scan: async (opts) => {
      calls.push(opts);
      return replies.shift() ?? { ok: true, data: [] };
    },
    populate: (d) => void populated.push(d),
    toast: (t) => void toasts.push(t),
    view: (v) => void views.push(v),
    log: () => undefined,
    warn: () => undefined,
    ...over,
  };
}

describe('T3: the core first scan', () => {
  beforeEach(() => _resetCoreFirstScanForTests());

  it('an empty record: one rescan with a progress toast, then the lists', async () => {
    const d = deps({ replies: [{ ok: true, data: [] }, { ok: true, data: [plugin('Surge XT'), plugin('Valhalla', false)] }] });
    expect(await runCoreFirstScan(d)).toBe('scanned');
    // S-555: the plain request carries the long bound too (it walks on the core's first call)
    expect(d.calls).toEqual([{ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }, { rescan: true, timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]);
    // S-555: the start notice is the scanning toast (a view), shown before the rescan and taken away after it
    expect(d.views.map((v) => v.active)).toEqual([true, false]);
    expect(d.toasts.map((t) => (t as { type: string }).type)).toEqual(['success']);
    expect(d.populated).toHaveLength(1);
    expect(d.populated[0]).toHaveLength(2);
  });

  it('a record that already lists plugins: no rescan, no toast', async () => {
    const d = deps({ replies: [{ ok: true, data: [plugin('Surge XT')] }] });
    expect(await runCoreFirstScan(d)).toBe('known');
    expect(d.calls).toEqual([{ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]);
    expect(d.toasts).toEqual([]);
    expect(d.views).toEqual([]);
  });

  it('a core that does not serve plugin.scan: says so once per run, lists nothing, scans nothing', async () => {
    const d = deps({ canScan: () => false });
    expect(await runCoreFirstScan(d)).toBe('not-served');
    expect(await runCoreFirstScan(d)).toBe('not-served');
    expect(d.calls).toEqual([]);
    expect(d.toasts).toHaveLength(1);
    expect(d.populated).toEqual([[], []]);
  });

  it('a failed first scan: a warning, an empty list, never a throw', async () => {
    const d = deps({ replies: [{ ok: true, data: [] }, { ok: false, error: 'RPC_TIMEOUT' }] });
    expect(await runCoreFirstScan(d)).toBe('failed');
    expect(d.populated).toEqual([[]]);
    expect((d.toasts[0] as { type: string }).type).toBe('warning');
    const boom = deps({ scan: async () => Promise.reject(new Error('socket closed')) });
    expect(await runCoreFirstScan(boom)).toBe('failed');
  });

  it('concurrent starts share one run', async () => {
    const d = deps({ replies: [{ ok: true, data: [plugin('A')] }] });
    const [a, b] = await Promise.all([runCoreFirstScan(d), runCoreFirstScan(d)]);
    expect([a, b]).toEqual(['known', 'known']);
    expect(d.calls).toHaveLength(1);
  });
});

describe('S-549 S6: the first scan never races an open', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    _resetCoreFirstScanForTests();
  });
  afterEach(() => {
    _resetCoreFirstScanForTests();
    jest.useRealTimers();
  });

  it('armed at connect, it starts only once the app is idle with a new-engine project open', async () => {
    let idle = false;
    const start = jest.fn(async () => 'known');
    armCoreFirstScan(start, () => idle, 1000);
    jest.advanceTimersByTime(5000);
    expect(start).not.toHaveBeenCalled();
    idle = true;
    jest.advanceTimersByTime(1000);
    expect(start).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10000);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a new connect re-arms (the earlier one never fires)', () => {
    const first = jest.fn(async () => 'x');
    const second = jest.fn(async () => 'y');
    armCoreFirstScan(first, () => true, 1000);
    armCoreFirstScan(second, () => true, 1000);
    jest.advanceTimersByTime(1000);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('the disarm stops it', () => {
    const start = jest.fn(async () => 'x');
    const disarm = armCoreFirstScan(start, () => true, 1000);
    disarm();
    jest.advanceTimersByTime(5000);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('T3: the plugin scan cache serves the core\'s own list', () => {
  const warn = jest.spyOn(console, 'warn');
  beforeEach(() => {
    scanPlugins.mockReset();
    warn.mockImplementation(() => undefined);
    setActiveEngineProfile(CORE_PROFILE);
  });
  afterAll(() => {
    warn.mockRestore();
  });

  it("the core's own list is served on core projects (S-880 P10b: there is no other engine's list)", async () => {
    const cache = new PluginScanCacheServiceImpl();
    cache.populateFromScanResult([plugin('Core Synth')] as never);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['Core Synth']);
  });
});
