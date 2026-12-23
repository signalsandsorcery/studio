/**
 * S-555 round 3 (red team on s555-d3f69a6d): the first scan is abortable (B1: an engine crash or heal mid scan
 * leaves its plugin.scan unanswered), a refused/failed end with a list is a warning (S1), a non-retryable refusal is
 * not retried (S2), "pending" is capped (S3), and only a cancel the core took counts (S4). A scripted fake core; the
 * plugin scan cache is the real one with the engine mocked. Nothing connects.
 */

const scanPlugins = jest.fn();
const getUnsupportedPlugins = jest.fn(async () => ({ ok: true, data: [] }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ scanPlugins, getUnsupportedPlugins })),
}));

import {
  CORE_FIRST_SCAN_TIMEOUT_MS,
  LINK_LOST_MS,
  PENDING_CAP_MS,
  _resetCoreFirstScanForTests,
  abortCoreFirstScan,
  armCoreFirstScan,
  cancelCoreFirstScan,
  coreFirstScanPhase,
  corePendingRead,
  runCoreFirstScan,
  type CoreFirstScanDeps,
  type CoreScanView,
  type ScanReply,
} from '../core-first-scan';
import { CORE_FIRST_SCAN_WAIT_MS, PluginScanCacheServiceImpl } from '../plugin-scan-cache';
import { plugin_scan_cancel } from '../../tools/app-care-tools';
import { CORE_PROFILE, setActiveEngineProfile } from '../engine-profile';

function plugin(name: string): Record<string, unknown> {
  return { pluginId: `VST3-${name}-1-2`, name, manufacturer: 'Acme', type: 'vst3', category: 'Instrument', numInputs: 0, numOutputs: 2, isSynth: true };
}

interface Fake {
  deps: CoreFirstScanDeps;
  calls: unknown[];
  views: CoreScanView[];
  toasts: Array<{ type: string; title: string; message: string }>;
  populated: unknown[][];
  emit(p: Record<string, unknown>): void;
  alive: boolean;
}

function fake(scan: CoreFirstScanDeps['scan'], over: Partial<CoreFirstScanDeps> = {}): Fake {
  const listeners = new Set<(p: Record<string, unknown>) => void>();
  const f: Fake = {
    calls: [],
    views: [],
    toasts: [],
    populated: [],
    alive: true,
    emit: (p) => {
      for (const l of [...listeners]) l(p);
    },
    deps: {
      canScan: () => true,
      scan: async (o) => {
        f.calls.push(o);
        return scan(o);
      },
      populate: (d) => void f.populated.push(d),
      toast: (t) => void f.toasts.push({ type: t.type, title: t.title, message: t.message }),
      view: (v) => void f.views.push(v),
      onProgress: (l) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
      alive: () => f.alive,
      log: () => undefined,
      warn: () => undefined,
      ...over,
    },
  };
  return f;
}

const never = (): Promise<ScanReply> => new Promise<ScanReply>(() => undefined);
const ev = (phase: string, done: number, total: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  phase, done, total, probed: done, elapsedMs: 0, ...extra,
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('S-555 r3 B1: a first scan whose engine went away', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
  });
  afterEach(() => {
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
    jest.useRealTimers();
  });

  it('a crash mid scan + reconnect (re-arm) ends the hung run and the new start runs a fresh first scan', async () => {
    const old = fake(async () => {
      old.emit(ev('probing', 0, 50, { path: '/p/A.vst3' }));
      return never();
    });
    const first = runCoreFirstScan(old.deps);
    await flush();
    expect(coreFirstScanPhase()).toBe('running');
    expect(old.views.at(-1)?.active).toBe(true);

    // the new connect arms the new start: the old run ends now (failed), its toast goes, the state is pending
    const fresh = fake(async () => ({ ok: true, data: [plugin('A'), plugin('B')] }));
    armCoreFirstScan(() => runCoreFirstScan(fresh.deps), () => true, 1000);
    expect(await first).toBe('failed');
    expect(old.views.at(-1)?.active).toBe(false);
    expect(coreFirstScanPhase()).toBe('pending');
    expect(await cancelCoreFirstScan()).toBe(false); // Cancel never reaches the retired run

    jest.advanceTimersByTime(1000);
    await flush();
    expect(fresh.calls).toEqual([{ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]);
    await flush();
    expect(coreFirstScanPhase()).toBe('settled');
    expect(fresh.populated).toEqual([[plugin('A'), plugin('B')]]);
    // the old run is muted: late progress never reaches its toast
    old.emit(ev('probing', 1, 50));
    expect(old.views.at(-1)?.active).toBe(false);
  });

  it('a link down for LINK_LOST_MS ends the run, with a warning and the toast taken away', async () => {
    const f = fake(async () => {
      f.emit(ev('probing', 0, 9));
      return never();
    });
    const run = runCoreFirstScan(f.deps);
    await flush();
    f.alive = false;
    jest.advanceTimersByTime(LINK_LOST_MS - 2000);
    expect(coreFirstScanPhase()).toBe('running');
    jest.advanceTimersByTime(4000);
    expect(await run).toBe('failed');
    expect(coreFirstScanPhase()).toBe('pending');
    expect(f.views.at(-1)?.active).toBe(false);
    expect(f.toasts).toEqual([expect.objectContaining({ type: 'warning', title: 'Plugin scan interrupted' })]);
  });

  it('a short blip (the link back within LINK_LOST_MS) does not end it', async () => {
    let answer: (r: ScanReply) => void = () => undefined;
    const f = fake(() => new Promise<ScanReply>((r) => (answer = r)));
    const run = runCoreFirstScan(f.deps);
    await flush();
    f.alive = false;
    jest.advanceTimersByTime(4000);
    f.alive = true;
    jest.advanceTimersByTime(LINK_LOST_MS * 2);
    expect(coreFirstScanPhase()).toBe('running');
    answer({ ok: true, data: [plugin('A')] });
    expect(await run).toBe('scanned');
  });

  it("a cache read waits at most CORE_FIRST_SCAN_WAIT_MS for a hung run, then serves what is there, uncached", async () => {
    scanPlugins.mockReset();
    const cache = new PluginScanCacheServiceImpl();
    const f = fake(() => never());
    void runCoreFirstScan(f.deps);
    let got: unknown[] | null = null;
    const read = cache.getAvailableInstruments().then((l) => (got = l));
    await flush();
    jest.advanceTimersByTime(CORE_FIRST_SCAN_WAIT_MS - 1);
    await flush();
    expect(got).toBeNull();
    jest.advanceTimersByTime(1);
    await read;
    expect(got).toEqual([]);
    expect(cache.isCacheValid).toBe(false);
    expect(scanPlugins).not.toHaveBeenCalled();
    abortCoreFirstScan('test end');
  });
});

describe('S-555 r3 S1/S2/S4', () => {
  beforeEach(() => _resetCoreFirstScanForTests());
  afterEach(() => _resetCoreFirstScanForTests());

  it('S1: a refused / failed end with a list keeps the list and warns with the reason', async () => {
    for (const phase of ['refused', 'failed']) {
      _resetCoreFirstScanForTests();
      const f = fake(async () => {
        f.emit(ev('probing', 0, 4));
        f.emit(ev(phase, 1, 4, { reason: 'another core holds the record' }));
        return { ok: true, data: [plugin('A')] };
      });
      expect(await runCoreFirstScan(f.deps)).toBe('failed');
      expect(f.populated).toEqual([[plugin('A')]]);
      expect(f.toasts).toHaveLength(1);
      expect(f.toasts[0]).toEqual(expect.objectContaining({ type: 'warning', title: 'Plugin scan did not finish' }));
      expect(f.toasts[0].message).toContain('another core holds the record');
      expect(f.calls).toHaveLength(1);
    }
  });

  it('S2: PLUGIN_SCAN_REFUSED (retryable false, in details) is not retried at once', async () => {
    const f = fake(async () => ({
      ok: false,
      error: 'The plugin scan was refused: read-only',
      errorCode: 'PLUGIN_SCAN_REFUSED',
      details: { retryable: false, why: 'read-only' },
    }));
    expect(await runCoreFirstScan(f.deps)).toBe('failed');
    expect(f.calls).toHaveLength(1);
    expect(f.toasts[0]).toEqual(expect.objectContaining({ type: 'warning' }));
  });

  it('S2: any typed retryable:false is honoured too', async () => {
    const f = fake(async () => ({ ok: false, error: 'no', errorCode: 'SOMETHING', retryable: false }));
    expect(await runCoreFirstScan(f.deps)).toBe('failed');
    expect(f.calls).toHaveLength(1);
  });

  it('S4: a cancel the core did not take (cancelled:false) does not mark the run cancelled', async () => {
    let answer: (r: ScanReply) => void = () => undefined;
    const f = fake(() => new Promise<ScanReply>((r) => (answer = r)), { cancel: async () => false });
    const run = runCoreFirstScan(f.deps);
    await flush();
    expect(await cancelCoreFirstScan()).toBe(false);
    f.emit(ev('probing', 0, 2));
    f.emit(ev('done', 2, 2));
    answer({ ok: true, data: [plugin('A'), plugin('B')] });
    expect(await run).toBe('scanned');
    expect(f.toasts).toEqual([expect.objectContaining({ type: 'success' })]);
  });
});

describe('S-555 r3 S3: pending is capped', () => {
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

  it('armed with no core project opening: past the cap a plain read starts the first scan (with its toast) and gets its list', async () => {
    const cache = new PluginScanCacheServiceImpl();
    const f = fake(async () => {
      f.emit(ev('probing', 0, 1));
      f.emit(ev('done', 1, 1));
      return { ok: true, data: [plugin('A')] };
    }, { populate: (d) => cache.populateFromScanResult(d as never) });
    // idle never comes (the welcome screen: no core project open)
    armCoreFirstScan(() => runCoreFirstScan(f.deps), () => false, 1000, () => false);
    expect(await cache.getAvailableInstruments()).toEqual([]); // inside the cap: no ask
    expect(f.calls).toEqual([]);
    jest.advanceTimersByTime(PENDING_CAP_MS);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A']);
    expect(f.calls).toHaveLength(1);
    expect(f.views[0]).toEqual(expect.objectContaining({ active: true }));
    expect(scanPlugins).not.toHaveBeenCalled();
  });

  it('an open in progress keeps it waiting past the cap', () => {
    let busy = true;
    const start = jest.fn(async () => 'x');
    armCoreFirstScan(start, () => false, 1000, () => busy);
    jest.advanceTimersByTime(PENDING_CAP_MS * 3);
    expect(corePendingRead()).toBe('wait');
    expect(start).not.toHaveBeenCalled();
    busy = false;
    // the armed start fires now (this stand-in is not runCoreFirstScan, so nothing is running after it)
    expect(corePendingRead()).toBe('wait');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('never armed (the wiring failed): past the cap the cache asks itself, on the long bound', async () => {
    const cache = new PluginScanCacheServiceImpl();
    scanPlugins.mockResolvedValue({ ok: true, data: [plugin('A')] });
    expect(await cache.getAvailableInstruments()).toEqual([]);
    expect(scanPlugins).not.toHaveBeenCalled();
    jest.advanceTimersByTime(PENDING_CAP_MS);
    expect((await cache.getAvailableInstruments()).map((i) => i.name)).toEqual(['A']);
    expect(scanPlugins.mock.calls).toEqual([[{ timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS }]]);
  });
});

describe('a slow first scan that a tool cancels', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    _resetCoreFirstScanForTests();
    setActiveEngineProfile(CORE_PROFILE);
  });
  afterEach(() => {
    _resetCoreFirstScanForTests();
    jest.useRealTimers();
  });

  it('ends, keeps the plugins found so far, says so, and leaves nothing to cancel', async () => {
    let end: (r: ScanReply) => void = () => undefined;
    const f = fake(() => new Promise<ScanReply>((resolve) => (end = resolve)), {
      cancel: async () => {
        end({ ok: true, data: [plugin('Found')], cancelled: true } as unknown as ScanReply);
        return true;
      },
    });
    const run = runCoreFirstScan(f.deps);
    await flush();
    f.emit(ev('probing', 1, 400));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(f.views.at(-1)).toMatchObject({ active: true, cancellable: true });
    expect(await plugin_scan_cancel.handler({})).toMatchObject({ success: true, changes: { cancelled: true } });
    await jest.advanceTimersByTimeAsync(0);
    f.emit(ev('cancelled', 1, 400));
    await jest.advanceTimersByTimeAsync(5_000);
    await run;
    expect(f.populated).toEqual([[expect.objectContaining({ name: 'Found' })]]);
    expect(f.views.at(-1)).toMatchObject({ active: false });
    expect(f.toasts.map(({ title }) => title)).toEqual(['Plugin scan cancelled']);
    expect(await plugin_scan_cancel.handler({})).toMatchObject({ success: false, error: 'no_scan' });
  });
});
