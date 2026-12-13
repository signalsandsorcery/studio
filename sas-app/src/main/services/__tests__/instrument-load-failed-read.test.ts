/**
 * S-040 (3): a failed or timed-out plugin read never loads a second
 * instrument (Steve, D-027: "6 other doubling paths (Rec.)").
 *
 * Covered here:
 *   - the shared strict reads (`instrument-slot-read`): a successful read is
 *     "found" or "absent"; a FAILED read is "unreadable" (structural
 *     `readFailed`, never an error string), after ONE longer retry when it
 *     timed out (`errorCode` RPC_TIMEOUT);
 *   - path (v) `PluginHostImpl.setTrackInstrument`: `getTrackPlugins` answered
 *     [] on a failed read, so nothing was removed and the new instrument
 *     stacked on the old one. Now the swap is refused (PluginError
 *     ENGINE_ERROR, details.code 'chain_unreadable') before any change;
 *   - path (vi) the project loader's instrument step for a REUSED track
 *     (`planReusedTrackInstrument`, engine-load): an unreadable rack is a SKIP
 *     (no load, no preset apply; the next load retries), never "no
 *     instrument". The load itself goes on.
 * Paths (i)-(iv) have their own suites (*-failed-read.test.ts).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── PluginHost harness (plugin-host-instrument-sampler.test.ts's) ─────────
interface MockEngine {
  getPluginList: MockFn;
  removePlugin: MockFn;
  loadPlugin: MockFn;
  projectSave: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
}
const mockEngine: MockEngine = {
  getPluginList: jest.fn() as MockFn,
  removePlugin: jest.fn() as MockFn,
  loadPlugin: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));
const mockDbRun = jest.fn() as MockFn;
const mockDbGet = jest.fn() as MockFn;
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({ getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data') }));
jest.mock('../debounced-project-save', () => ({ scheduleProjectSave: jest.fn() }));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { RPC_TIMEOUT, type BridgeResult, type PluginInfo } from '../../../audio-engine/bridge-interface';
import { lookupInstrumentSlot, lookupNamedPluginSlot, CHAIN_UNREADABLE } from '../instrument-slot-read';
import { planReusedTrackInstrument, findRackInstrumentsStrict } from '../rack-instrument-guard';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const DIVA: PluginInfo = { index: 0, name: 'Diva', type: 'vst3', pluginId: '2023', identifier: 'VST3-Diva', enabled: true, hasState: true };
const VOLUME: PluginInfo = { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: '2020', enabled: true, hasState: false };
const timedOut: BridgeResult<PluginInfo[]> = { ok: false, error: 'plugin.list timed out', errorCode: RPC_TIMEOUT };

/** A tiny engine for the helpers: answers the scripted reads in order (the last one repeats). */
function scriptedEngine(...answers: Array<BridgeResult<PluginInfo[]>>): {
  getPluginList: jest.Mock<(trackId: string, opts?: { timeoutMs?: number }) => Promise<BridgeResult<PluginInfo[]>>>;
} {
  let i = 0;
  return {
    getPluginList: jest.fn(
      async (_trackId: string, _opts?: { timeoutMs?: number }): Promise<BridgeResult<PluginInfo[]>> =>
        answers[Math.min(i++, answers.length - 1)]
    ),
  };
}

describe('S-040: strict instrument-slot reads (the shared helper)', () => {
  it('a successful read is found / absent; a failed read is unreadable, never "absent"', async () => {
    await expect(lookupInstrumentSlot(scriptedEngine({ ok: true, data: [DIVA, VOLUME] }), 't')).resolves.toMatchObject({
      kind: 'found',
      pluginIndex: 0,
    });
    await expect(lookupInstrumentSlot(scriptedEngine({ ok: true, data: [VOLUME] }), 't')).resolves.toMatchObject({ kind: 'absent' });
    await expect(lookupNamedPluginSlot(scriptedEngine({ ok: true, data: [DIVA] }), 't', 'Surge XT')).resolves.toMatchObject({
      kind: 'absent',
    });
    await expect(lookupNamedPluginSlot(scriptedEngine({ ok: false, error: 'boom' }), 't', 'Surge XT')).resolves.toMatchObject({
      kind: 'unreadable',
    });
  });

  it('a TIMED-OUT read is retried exactly once with the longer budget', async () => {
    const stillOut = scriptedEngine(timedOut);
    await expect(lookupInstrumentSlot(stillOut, 't')).resolves.toMatchObject({ kind: 'unreadable' });
    expect(stillOut.getPluginList.mock.calls).toEqual([['t'], ['t', { timeoutMs: 15_000 }]]);

    const answers = scriptedEngine(timedOut, { ok: true, data: [DIVA, VOLUME] });
    await expect(lookupInstrumentSlot(answers, 't')).resolves.toMatchObject({ kind: 'found', pluginIndex: 0 });

    const other = scriptedEngine({ ok: false, error: 'track not found' });
    await lookupInstrumentSlot(other, 't');
    expect(other.getPluginList).toHaveBeenCalledTimes(1);
  });
});

describe('S-040 path (vi): the loader\'s instrument step for a REUSED track', () => {
  const isInstrument = async (p: Pick<PluginInfo, 'name'>): Promise<boolean> => p.name === 'Diva';

  it('an unreadable rack is a SKIP (after one timeout retry): never "no instrument", never a load', async () => {
    const engine = scriptedEngine(timedOut);
    await expect(planReusedTrackInstrument(engine, '2019', isInstrument)).resolves.toEqual({
      kind: 'skip',
      reason: 'plugin.list timed out',
    });
    expect(engine.getPluginList).toHaveBeenCalledTimes(2);
  });

  it('a rack that carries its instrument is reused; a rack read as empty loads one', async () => {
    await expect(planReusedTrackInstrument(scriptedEngine({ ok: true, data: [DIVA, VOLUME] }), '2019', isInstrument)).resolves.toEqual({
      kind: 'reuse',
      instrument: { index: 0, name: 'Diva', identifier: 'VST3-Diva', enabled: true },
    });
    await expect(planReusedTrackInstrument(scriptedEngine({ ok: true, data: [VOLUME] }), '2019', isInstrument)).resolves.toEqual({
      kind: 'load',
    });
  });

  it('findRackInstrumentsStrict reports the failure instead of an empty list', async () => {
    await expect(findRackInstrumentsStrict(scriptedEngine({ ok: false, error: 'engine busy' }), '2019', isInstrument)).resolves.toEqual({
      ok: false,
      error: 'engine busy',
    });
  });
});

describe('S-040 path (v): PluginHostImpl.setTrackInstrument on a failed chain read', () => {
  function makeOwnedHost(): PluginHostImpl {
    const host = new PluginHostImpl('synth-test', { projectId: 'proj-1' });
    host._setActiveSceneId('scene-X');
    (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-track-1');
    return host;
  }

  beforeEach(() => {
    for (const fn of Object.values(mockEngine)) (fn as MockFn).mockReset();
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockEngine.transportGetState.mockResolvedValue({ ok: true, data: {} });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
    mockDbGet.mockReset();
    mockDbRun.mockReset();
    // better-sqlite3's real shapes (S-307: the swap writes the track's own row by id and requires
    // exactly one changed row): the row carries its id, and a write reports `changes`.
    mockDbRun.mockReturnValue({ changes: 1 });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('refuses the swap (ENGINE_ERROR, code chain_unreadable) before removing or loading anything', async () => {
    mockEngine.getPluginList.mockResolvedValue(timedOut);

    const err = await makeOwnedHost()
      .setTrackInstrument('engine-track-1', 'Surge XT')
      .then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(PluginError);
    expect(err).toMatchObject({ code: 'ENGINE_ERROR', details: { code: CHAIN_UNREADABLE, trackId: 'engine-track-1', pluginId: 'Surge XT' } });
    expect((err as Error).message).toMatch(/^Could not read the plugin chain of "engine-track-1" \(.*\), so "Surge XT" was not loaded/);
    expect(mockEngine.getPluginList).toHaveBeenCalledTimes(2); // the one longer retry of a timeout
    expect(mockEngine.removePlugin).not.toHaveBeenCalled();
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
  });

});
