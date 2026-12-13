/**
 * @jest-environment node
 *
 * S-574 (Steve's trial: "the drum bus FX found not plugins .. which is weird because the synth bus had, plugins"):
 * on the engine core, an FX list read during its first plugin scan (pending or running) is served what the cache holds
 * for the core, uncached (S-555), i.e. nothing yet; the SDK's pickers keep the first list they are given for the
 * panel's lifetime, so a panel whose picker opened in that window said "No FX plugins found" for the whole session.
 *   - the scan cache says whether a list is "not ready" (getAvailableFxStatus);
 *   - the host's getAvailableFx / rescanAvailableFx refuse a not-ready EMPTY list (retryable, PLUGIN_SCAN_IN_PROGRESS),
 *     so the picker keeps nothing and asks again on its next open; a finished scan's list is returned as before;
 *   - the answer is logged per panel (the first one, and every empty one), with its count and reason.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const scanPlugins = jest.fn();
const getUnsupportedPlugins = jest.fn(async () => ({ ok: true, data: [] }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ scanPlugins, getUnsupportedPlugins })),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { PENDING_CAP_MS, _resetCoreFirstScanForTests, armCoreFirstScan, runCoreFirstScan, type CoreFirstScanDeps } from '../core-first-scan';
import { PluginScanCacheServiceImpl, pluginScanCache } from '../plugin-scan-cache';
import { CORE_PROFILE, setActiveEngineProfile } from '../engine-profile';
import { answerFxList, _resetFxAnswerLogForTests } from '../plugin-host-mixins/bus';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

function fx(name: string): Record<string, unknown> {
  return { pluginId: `VST3-${name}-1-2`, name, manufacturer: 'Acme', type: 'vst3', category: 'Fx', numInputs: 2, numOutputs: 2, isSynth: false };
}

function deps(cache: PluginScanCacheServiceImpl, list: Array<Record<string, unknown>>): CoreFirstScanDeps {
  return {
    canScan: () => true,
    scan: async () => ({ ok: true, data: list }),
    populate: (d) => cache.populateFromScanResult(d as never),
    toast: () => undefined,
    view: () => undefined,
    onProgress: () => () => undefined,
    alive: () => true,
    log: () => undefined,
    warn: () => undefined,
  };
}

describe('S-574: the scan cache says when an FX list is not ready', () => {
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

  it('inside the pending window: an empty list marked not ready; after the first scan: the list, ready', async () => {
    const cache = new PluginScanCacheServiceImpl();
    armCoreFirstScan(() => runCoreFirstScan(deps(cache, [fx('Replika')])), () => false, 1000, () => false);
    const early = await cache.getAvailableFxStatus();
    expect(early).toMatchObject({ list: [], notReady: true });
    expect(early.why).toMatch(/first plugin scan is not finished \(phase pending\)/);
    jest.advanceTimersByTime(PENDING_CAP_MS);
    const late = await cache.getAvailableFxStatus();
    expect(late.notReady).toBe(false);
    expect(late.list.map((d) => d.name)).toEqual(['Replika']);
  });
});

describe('S-574: the host refuses a not-ready empty list (the picker must not keep it)', () => {
  let status: jest.SpiedFunction<typeof pluginScanCache.getAvailableFxStatus>;
  let logs: string[];
  beforeEach(() => {
    _resetFxAnswerLogForTests();
    logs = [];
    jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    status = jest.spyOn(pluginScanCache, 'getAvailableFxStatus');
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('not ready + empty: a retryable PLUGIN_SCAN_IN_PROGRESS refusal, logged with its reason', async () => {
    status.mockResolvedValue({ list: [], notReady: true, why: "the new engine's first plugin scan is not finished (phase running); served uncached" });
    const err = await answerFxList('@signalsandsorcery/drum-generator', 'getAvailableFx').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect(err).toMatchObject({ code: 'ENGINE_ERROR', details: { reason: 'PLUGIN_SCAN_IN_PROGRESS', retryable: true } });
    expect(logs).toEqual([expect.stringMatching(/\[PluginHost:@signalsandsorcery\/drum-generator\] getAvailableFx -> 0 effect\(s\): .*phase running.*refused as not ready/)]);
  });

  it('a finished list is returned (empty too: no effects installed is a real answer); logged once per panel', async () => {
    status.mockResolvedValue({ list: [{ pluginId: 'p', name: 'Replika', manufacturer: 'm', type: 'vst3', category: 'Fx' }], notReady: false, why: 'core scan list' });
    expect((await answerFxList('@a/synth', 'getAvailableFx')).map((d) => d.name)).toEqual(['Replika']);
    expect((await answerFxList('@a/synth', 'getAvailableFx')).length).toBe(1);
    expect(logs.filter((l) => l.includes('@a/synth'))).toHaveLength(1);
    status.mockResolvedValue({ list: [], notReady: false, why: 'engine scan list (0 plugin(s) scanned)' });
    expect(await answerFxList('@a/synth', 'getAvailableFx')).toEqual([]);
    // every empty answer is logged
    expect(logs.filter((l) => l.includes('@a/synth'))).toHaveLength(2);
  });

  it('not ready but the cache holds a list (a later read of the same open): that list', async () => {
    status.mockResolvedValue({ list: [{ pluginId: 'p', name: 'Replika', manufacturer: 'm', type: 'vst3', category: 'Fx' }], notReady: true, why: 'x' });
    expect((await answerFxList('@a/drums', 'rescanAvailableFx')).length).toBe(1);
  });
});
