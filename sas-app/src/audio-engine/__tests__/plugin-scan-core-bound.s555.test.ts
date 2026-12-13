/**
 * S-555: scanPlugins passes the caller's bound for a plain request (the core's first one walks), keeps 60 s by
 * default (the legacy engine's boot scan was unchanged), and cancelPluginScan is plugin.cancelScan. The RPC
 * transport is stubbed; no socket.
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { EngineClient } from '../engine-client';
import type { BridgeResult } from '../bridge-interface';
import { CORE_PROFILE, setActiveEngineProfile } from '../../main/services/engine-profile';
import { CORE_FIRST_SCAN_TIMEOUT_MS } from '../../main/services/core-first-scan';

function stubbed(): {
  engine: EngineClient;
  callMethod: jest.Mock<(method: string, params?: unknown) => Promise<BridgeResult<unknown>>>;
  callMethodWithTimeout: jest.Mock<(method: string, params?: unknown, timeoutMs?: number) => Promise<BridgeResult<unknown>>>;
} {
  const engine = new EngineClient({ enginePort: 1 });
  const callMethod = jest.fn(async (): Promise<BridgeResult<unknown>> => ({ ok: true, data: { cancelled: true } }));
  const callMethodWithTimeout = jest.fn(async (): Promise<BridgeResult<unknown>> => ({ ok: true, data: [] }));
  Object.assign(engine as unknown as Record<string, unknown>, { callMethod, callMethodWithTimeout });
  return { engine, callMethod, callMethodWithTimeout };
}

describe('S-555: plugin.scan bounds and plugin.cancelScan', () => {
  it('a plain request with a bound sends no flags and that bound', async () => {
    const { engine, callMethodWithTimeout } = stubbed();
    await engine.scanPlugins({ timeoutMs: 15 * 60 * 1000 });
    expect(callMethodWithTimeout).toHaveBeenCalledWith('plugin.scan', {}, 15 * 60 * 1000);
  });

  it('the default stays 60 s (the boot scan and every other caller)', async () => {
    const { engine, callMethodWithTimeout } = stubbed();
    await engine.scanPlugins();
    await engine.scanPlugins({ rescan: true });
    expect(callMethodWithTimeout.mock.calls).toEqual([
      ['plugin.scan', {}, 60000],
      ['plugin.scan', { rescan: true }, 60000],
    ]);
  });

  it('cancelPluginScan is plugin.cancelScan', async () => {
    const { engine, callMethod } = stubbed();
    const r = await engine.cancelPluginScan();
    expect(callMethod).toHaveBeenCalledWith('plugin.cancelScan', {});
    expect(r).toEqual({ ok: true, data: { cancelled: true } });
  });
});

describe('S-555 r3 N1: onLinkHealed', () => {
  it('fires on every link after the first, not on the first; unsubscribe stops it', () => {
    const engine = new EngineClient({ enginePort: 1 });
    const healed = jest.fn();
    const link = (): void => (engine as unknown as { onLinkEstablished(): void }).onLinkEstablished();
    link(); // the connect
    const off = engine.onLinkHealed(healed);
    expect(healed).not.toHaveBeenCalled();
    link(); // a heal
    expect(healed).toHaveBeenCalledTimes(1);
    off();
    link();
    expect(healed).toHaveBeenCalledTimes(1);
  });
});

describe('S-560 (S-555 red team NIT): a failed load on the core answers at once; the rescan runs in the background', () => {
  afterEach(() => setActiveEngineProfile(CORE_PROFILE));

  function failingLoad(): ReturnType<typeof stubbed> {
    const s = stubbed();
    s.callMethod.mockImplementation(async (): Promise<BridgeResult<unknown>> => ({ ok: false, error: 'not in the list', errorCode: 'PLUGIN_LOAD_FAILED' }));
    return s;
  }

  it('on the engine core: the load returns while the long-bound rescan is still walking, and is never re-issued', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const { engine, callMethod, callMethodWithTimeout } = failingLoad();
    let finishScan: (r: BridgeResult<unknown>) => void = () => undefined;
    callMethodWithTimeout.mockImplementation(() => new Promise<BridgeResult<unknown>>((resolve) => (finishScan = resolve)));
    const r = await engine.loadPlugin('t1', 'Surge XT'); // resolves with the scan still pending
    expect(r).toMatchObject({ ok: false, errorCode: 'PLUGIN_LOAD_FAILED' });
    expect(r.error).toMatch(/being rescanned in the background/);
    expect(callMethodWithTimeout.mock.calls).toEqual([['plugin.scan', { rescan: true }, CORE_FIRST_SCAN_TIMEOUT_MS]]);
    const loads = (): number => callMethod.mock.calls.filter((c) => c[0] === 'plugin.load').length;
    expect(loads()).toBe(1);
    // a second failed load while it walks (past the debounce) answers at once and starts no second walk
    (engine as unknown as { lastLoadRescanAt: number }).lastLoadRescanAt = 0;
    expect((await engine.loadPlugin('t1', 'Surge XT')).ok).toBe(false);
    expect(callMethodWithTimeout).toHaveBeenCalledTimes(1);
    finishScan({ ok: true, data: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loads()).toBe(2); // the user's two loads only: the rescan's end re-issues nothing
    expect((engine as unknown as { coreLoadRescan: unknown }).coreLoadRescan).toBeNull();
  });

  // S-871 (jest-zero review LOW-2): the two rescan cases 85de6969 deleted, in the core's shape (background walk, the
  // failed load answers at once)
  it('on the engine core: after the walk ends, a failure inside the 30 s debounce walks no more; one past it walks again', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const { engine, callMethodWithTimeout } = failingLoad();
    let now = 1_000_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect((await engine.loadPlugin('t1', 'Surge XT')).ok).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 0)); // the first walk ends
      expect((engine as unknown as { coreLoadRescan: unknown }).coreLoadRescan).toBeNull();
      now += 29_999;
      const inside = await engine.loadPlugin('t1', 'Surge XT');
      expect(inside.ok).toBe(false);
      expect(inside.error).not.toMatch(/being rescanned/);
      expect(callMethodWithTimeout).toHaveBeenCalledTimes(1);
      now += 1; // 30 s after the first walk started
      expect((await engine.loadPlugin('t1', 'Surge XT')).ok).toBe(false);
      expect(callMethodWithTimeout.mock.calls).toEqual([
        ['plugin.scan', { rescan: true }, CORE_FIRST_SCAN_TIMEOUT_MS],
        ['plugin.scan', { rescan: true }, CORE_FIRST_SCAN_TIMEOUT_MS],
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('on the engine core: a load the transport timed out walks nothing and leaves the debounce unused', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const { engine, callMethod, callMethodWithTimeout } = stubbed();
    callMethod.mockImplementationOnce(async (): Promise<BridgeResult<unknown>> => ({ ok: false, error: 'timed out', errorCode: 'RPC_TIMEOUT' }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await engine.loadPlugin('t1', 'Kontakt 8')).toMatchObject({ ok: false, errorCode: 'RPC_TIMEOUT' });
      expect(callMethodWithTimeout).not.toHaveBeenCalled();
      expect((engine as unknown as { lastLoadRescanAt: number }).lastLoadRescanAt).toBe(0);
      // the next definite failure still rescans at once: the timeout did not use the debounce up
      callMethod.mockImplementationOnce(async (): Promise<BridgeResult<unknown>> => ({ ok: false, error: 'not in the list', errorCode: 'PLUGIN_LOAD_FAILED' }));
      expect((await engine.loadPlugin('t1', 'Surge XT')).error).toMatch(/being rescanned in the background/);
      expect(callMethodWithTimeout).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('on the engine core: a rescan that fails or throws is only logged', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const { engine, callMethodWithTimeout } = failingLoad();
    callMethodWithTimeout.mockRejectedValueOnce(new Error('link lost'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await engine.loadPlugin('t1', 'Surge XT')).ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn.mock.calls.flat().join(' ')).toMatch(/background plugin rescan failed: link lost/);
    warn.mockRestore();
  });
});
