/**
 * @jest-environment node
 *
 * S-700: in the trial core mode (SAS_TRIAL_NO_CORE_PLUGIN_SCAN=1, dev-only) the track pool is never built on the
 * engine core: no __pool scene, no track.create, no plugin.load 'Surge XT', and the boot line a driver asserts on.
 * Unset or packaged: the pool is built as before.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
  },
}));
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn().mockResolvedValue({ found: true, pluginIndex: 0 } as never),
}));

import type { EngineClient } from '../../../audio-engine/engine-client';
import { TrackPoolService } from '../track-pool-service';
import { CORE_PROFILE, setActiveEngineProfile } from '../engine-profile';
import { TRIAL_NO_CORE_PLUGIN_SCAN_ENV, TRIAL_POOL_SKIPPED_LINE, _resetTrialCoreGuardsForTests } from '../trial-core-guards';

type Fn = jest.Mock<(...args: unknown[]) => Promise<unknown>>;

function engine(port = 1): { e: EngineClient; calls: Record<string, Fn> } {
  const calls: Record<string, Fn> = {
    getOrCreateScene: jest.fn(async (): Promise<unknown> => ({ ok: true, data: { sceneId: 'pool', created: true } })),
    setSceneMute: jest.fn(async (): Promise<unknown> => ({ ok: true })),
    getTrackList: jest.fn(async (): Promise<unknown> => ({ ok: true, data: [] })),
    createTrack: jest.fn(async (name: unknown): Promise<unknown> => ({ ok: true, data: `guid-${String(name)}` })),
    loadPlugin: jest.fn(async (): Promise<unknown> => ({ ok: true, data: 0 })),
    deleteTrack: jest.fn(async (): Promise<unknown> => ({ ok: true })),
    setTrackMute: jest.fn(async (): Promise<unknown> => ({ ok: true })),
    setTrackName: jest.fn(async (): Promise<unknown> => ({ ok: true })),
    getTrackInfo: jest.fn(async (): Promise<unknown> => ({ ok: true, data: { id: 'x', name: 'x' } })),
    deleteScene: jest.fn(async (): Promise<unknown> => ({ ok: true })),
  };
  const e = { ...calls, enginePort: (): number => port } as unknown as EngineClient;
  return { e, calls };
}

let warn: jest.SpiedFunction<typeof console.warn>;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockPackaged.value = false;
  delete process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV];
  _resetTrialCoreGuardsForTests();
});
afterEach(() => {
  delete process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV];
  setActiveEngineProfile(CORE_PROFILE);
  jest.restoreAllMocks();
});

describe('the track pool in the trial core mode', () => {
  it('set, the core profile: nothing is sent, the boot line is logged, claims answer null', async () => {
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    setActiveEngineProfile(CORE_PROFILE);
    const { e, calls } = engine();
    const pool = new TrackPoolService();
    await pool.initialize(e);
    for (const f of Object.values(calls)) expect(f).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(TRIAL_POOL_SKIPPED_LINE);
    expect(await pool.claimTrack()).toBeNull();
  });

  it('set, on any engine port (no peer-kind lookup: the core is the only engine): skipped too', async () => {
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    const { e, calls } = engine(40010);
    await new TrackPoolService().initialize(e);
    expect(calls.getOrCreateScene).not.toHaveBeenCalled();
  });

  it('unset, or packaged: built on the core as before', async () => {
    setActiveEngineProfile(CORE_PROFILE);
    const a = engine();
    await new TrackPoolService().initialize(a.e);
    expect(a.calls.getOrCreateScene).toHaveBeenCalled();
    process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV] = '1';
    mockPackaged.value = true;
    const b = engine();
    await new TrackPoolService().initialize(b.e);
    expect(b.calls.getOrCreateScene).toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalledWith(TRIAL_POOL_SKIPPED_LINE);
  });
});
