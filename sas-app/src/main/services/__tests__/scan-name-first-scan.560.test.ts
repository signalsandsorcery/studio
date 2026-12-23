/**
 * #560: an editor opened right after a start asks for a class id's name before the app has read the core's first scan
 * (pending until the idle tick, or running). scanNameOfClassId waits for that scan, bounded, then looks once more, so
 * Surge XT gets no reset guard; with the scan already read, or nothing to wait for, it never waits.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn() }));
jest.mock('../../toast-helper', () => ({ toast: { warning: jest.fn(), info: jest.fn(), success: jest.fn(), error: jest.fn() } }));

const SURGE = 'abcdef019182faeb566d624153675854';
const scanned = new Map<string, { descriptor: { name: string }; instrument: boolean }>();
const reads = { n: 0 };
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getByClassId: async (id: string) => {
      reads.n += 1;
      return scanned.get(id) ?? null;
    },
  },
}));

import { _resetCoreFirstScanForTests, armCoreFirstScan, coreFirstScanEndedWithin, runCoreFirstScan, type CoreFirstScanDeps, type ScanReply } from '../core-first-scan';
import { _setFirstScanNameWaitForTests, scanNameOfClassId } from '../core-plugin-hosting';
import { instrumentEditorGuard } from '../core-plugin-editors';

/** A first scan whose reply comes when `release` is called; its populate names Surge XT. */
function heldScan(): { deps: CoreFirstScanDeps; release: () => void } {
  let release: () => void = () => undefined;
  const reply = new Promise<ScanReply>((r) => (release = () => r({ ok: true, data: [{ pluginId: 'vst3:Surge XT', name: 'Surge XT', isSynth: true }] })));
  const deps: CoreFirstScanDeps = {
    canScan: () => true,
    scan: () => reply,
    populate: () => void scanned.set(SURGE, { descriptor: { name: 'Surge XT' }, instrument: true }),
    toast: () => undefined,
    view: () => undefined,
    log: () => undefined,
    warn: () => undefined,
  };
  return { deps, release: () => release() };
}

describe('#560: the class id name waits for the first scan', () => {
  let warn: jest.SpiedFunction<typeof console.warn>;
  beforeEach(() => {
    _resetCoreFirstScanForTests();
    _setFirstScanNameWaitForTests(null);
    scanned.clear();
    reads.n = 0;
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    _resetCoreFirstScanForTests();
    warn.mockRestore();
  });

  it('a pending first scan: the open waits for the idle tick and the scan, then names Surge XT (no guard)', async () => {
    const s = heldScan();
    let idle = false;
    armCoreFirstScan(() => runCoreFirstScan(s.deps), () => idle, 20);
    const name = scanNameOfClassId(SURGE);
    await new Promise((r) => setTimeout(r, 60));
    idle = true; // the open finished: the next tick starts the scan
    await new Promise((r) => setTimeout(r, 60));
    s.release();
    const got = await name;
    expect(got).toBe('Surge XT');
    expect(instrumentEditorGuard(got ?? SURGE)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a running first scan: the open waits for it, then names Surge XT', async () => {
    const s = heldScan();
    void runCoreFirstScan(s.deps);
    const name = scanNameOfClassId(SURGE);
    setTimeout(s.release, 30);
    expect(await name).toBe('Surge XT');
  });

  it('a name the scan already has: one read, no wait', async () => {
    scanned.set(SURGE, { descriptor: { name: 'Surge XT' }, instrument: true });
    const s = heldScan();
    armCoreFirstScan(() => runCoreFirstScan(s.deps), () => false, 20); // pending forever: a wait would hang the bound
    _setFirstScanNameWaitForTests(10_000);
    const t0 = Date.now();
    expect(await scanNameOfClassId(SURGE)).toBe('Surge XT');
    expect(Date.now() - t0).toBeLessThan(9_000); // no part of the wait, on however busy a computer
    expect(reads.n).toBe(1);
  }, 15_000);

  it('nothing armed or running: no wait, the fallback, said once', async () => {
    _setFirstScanNameWaitForTests(10_000);
    const t0 = Date.now();
    expect(await scanNameOfClassId(SURGE)).toBeNull();
    expect(await scanNameOfClassId(SURGE)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(9_000); // no part of the wait, on however busy a computer
    expect(warn).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('the wait is bounded: a first scan that never starts gives the fallback after the bound', async () => {
    const s = heldScan();
    armCoreFirstScan(() => runCoreFirstScan(s.deps), () => false, 20);
    _setFirstScanNameWaitForTests(150);
    const t0 = Date.now();
    expect(await scanNameOfClassId(SURGE)).toBeNull();
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(140);
  });

  it('a settled first scan whose list lacks the id: one more read, then the fallback', async () => {
    const s = heldScan();
    s.deps.populate = () => undefined;
    const run = runCoreFirstScan(s.deps);
    s.release();
    await run;
    expect(await coreFirstScanEndedWithin(0)).toBe(true);
    expect(await scanNameOfClassId(SURGE)).toBeNull();
    expect(reads.n).toBe(2);
  });

  it('a non-class-id identifier never reads or waits', async () => {
    expect(await scanNameOfClassId('VST3-Diva-1a2b3c4d-5e6f7a8b')).toBeNull();
    expect(reads.n).toBe(0);
  });
});
