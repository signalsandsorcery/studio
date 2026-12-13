/**
 * #558: a pool filled before the engine's first plugin scan finished (every Surge XT load refused SCAN_NOT_READY)
 * fills itself again on a bounded backoff; any other failure is not retried; a drain cancels the retry.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { TrackPoolService, TARGET_POOL_SIZE, SCAN_RETRY_DELAYS_MS, resetTrackPoolService, POOL_GAVE_UP_TITLE, POOL_GAVE_UP_MESSAGE, poolNoticeFor } from '../track-pool-service';
import { CORE_LOAD_RESCAN_HINT } from '../../../audio-engine/engine-mixins/plugin';

const mockShowToast = jest.fn();
jest.mock('../../toast-helper', () => ({ showToast: (o: unknown) => mockShowToast(o) }));
let mockSurgeInstalled = false;
let mockProjectOpen = false;
jest.mock('../core-project-state', () => ({ isCoreProjectOpenOrOpening: () => mockProjectOpen }));
let mockSurgeLoads = false;
jest.mock('../plugin-scan-cache', () => ({ pluginScanCache: { isAvailableByName: async () => mockSurgeLoads } }));
jest.mock('../../surge-manager', () => ({ getSurgeManager: () => ({ getStatus: () => ({ installed: mockSurgeInstalled }) }) }));
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn().mockResolvedValue({ found: true, pluginIndex: 0 } as never),
}));

type Load = { ok: boolean; data?: number; error?: string; errorCode?: string };

function engine(load: () => Load): Record<string, jest.Mock<any>> {
  return {
    createTrack: jest.fn<any>().mockImplementation((name: string) => Promise.resolve({ ok: true, data: `guid-${name}` })),
    deleteTrack: jest.fn<any>().mockResolvedValue({ ok: true }),
    loadPlugin: jest.fn<any>().mockImplementation(() => Promise.resolve(load())),
    setTrackMute: jest.fn<any>().mockResolvedValue({ ok: true }),
    setTrackName: jest.fn<any>().mockResolvedValue({ ok: true }),
    getTrackInfo: jest.fn<any>().mockResolvedValue({ ok: true, data: { id: 'x', name: 'x' } }),
    getOrCreateScene: jest.fn<any>().mockResolvedValue({ ok: true, data: { sceneId: 'pool-scene', created: true } }),
    getTrackList: jest.fn<any>().mockResolvedValue({ ok: true, data: [] }),
    setSceneMute: jest.fn<any>().mockResolvedValue({ ok: true }),
    deleteScene: jest.fn<any>().mockResolvedValue({ ok: true }),
  };
}

const notReady: Load = { ok: false, error: `Failed to load plugin: Surge XT (${CORE_LOAD_RESCAN_HINT})`, errorCode: 'SCAN_NOT_READY' };

async function settle(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

describe('the track pool after an unfinished first plugin scan (#558)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetTrackPoolService();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('fills again once the scan has finished', async () => {
    let scanned = false;
    const e = engine(() => (scanned ? { ok: true, data: 0 } : notReady));
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    expect(pool.getPoolSize()).toBe(0);
    scanned = true;
    await settle(SCAN_RETRY_DELAYS_MS[0]);
    expect(pool.getPoolSize()).toBe(TARGET_POOL_SIZE);
  });

  it('recognises the refusal by its hint alone, and stops after the last delay', async () => {
    const e = engine(() => ({ ok: false, error: `plugin.load failed (${CORE_LOAD_RESCAN_HINT})` }));
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    const fills = (): number => e.getOrCreateScene.mock.calls.length;
    for (const d of SCAN_RETRY_DELAYS_MS) await settle(d);
    expect(fills()).toBe(1 + SCAN_RETRY_DELAYS_MS.length);
    await settle(120_000);
    expect(fills()).toBe(1 + SCAN_RETRY_DELAYS_MS.length);
  });

  it('does not retry another failure, and a drain (a project open) stops the pool retry: never rebuilt in a project', async () => {
    const other = engine(() => ({ ok: false, error: 'Failed to load plugin: Surge XT', errorCode: 'NOT_FOUND' }));
    const a = new TrackPoolService();
    await a.initialize(other as never);
    await settle(60_000);
    expect(other.getOrCreateScene.mock.calls.length).toBe(1);

    const e = engine(() => notReady);
    const b = new TrackPoolService();
    await b.initialize(e as never);
    mockProjectOpen = true; // the drain is the project switch's cleanup: a user project is now open
    await b.drain();
    await settle(60_000);
    // #613 (mac-b's data-safety finding): nothing is built inside the user's project after the drain
    expect(e.getOrCreateScene.mock.calls.length).toBe(1);
    mockProjectOpen = false;
  });
});

describe('#613: when the retries run out the user is told, once, with a Rescan; a refill starts over', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetTrackPoolService();
    mockShowToast.mockClear();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const exhaust = async (): Promise<void> => {
    for (const d of SCAN_RETRY_DELAYS_MS) await settle(d);
    await settle(10);
  };

  it('says why and what to do once the delays are spent, with a Rescan action, and reports gaveUp', async () => {
    const e = engine(() => notReady);
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    expect(mockShowToast).not.toHaveBeenCalled();
    await exhaust();
    expect(pool.status()).toMatchObject({ size: 0, gaveUp: true, waitingForPluginScan: false });
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', title: POOL_GAVE_UP_TITLE, message: POOL_GAVE_UP_MESSAGE, duration: 0, action: { label: 'Rescan', id: 'surge-rescan' },
    }));
    expect(POOL_GAVE_UP_MESSAGE).toMatch(/Surge XT wasn't found\. Install it, then click Rescan\./);
    await settle(60_000);
    expect(mockShowToast).toHaveBeenCalledTimes(1); // never repeated by itself
  });

  it('a Rescan that still finds no Surge XT retries afresh and tells the user again when it gives up', async () => {
    const e = engine(() => notReady);
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await exhaust();
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    await pool.refill(); // the user clicked Rescan, Surge XT still missing
    expect(pool.status().gaveUp).toBe(false);
    await exhaust();
    expect(pool.status().gaveUp).toBe(true);
    expect(mockShowToast).toHaveBeenCalledTimes(2);
  });

  it('refill after Surge is installed fills the pool and clears gaveUp, with no restart', async () => {
    let installed = false;
    const e = engine(() => (installed ? { ok: true, data: 0 } : notReady));
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await exhaust();
    expect(pool.status().gaveUp).toBe(true);
    installed = true; // Surge XT installed mid-session
    await pool.refill();
    expect(pool.status()).toMatchObject({ size: TARGET_POOL_SIZE, gaveUp: false });
  });
});

describe('#613 rework (mac-b): a project open keeps the wait; the notice matches the cause', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetTrackPoolService();
    mockShowToast.mockClear();
    mockSurgeInstalled = false;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const exhaust = async (): Promise<void> => {
    for (const d of SCAN_RETRY_DELAYS_MS) await settle(d);
    await settle(10);
  };

  it('a drain (a project opened) while the pool waits: NOTHING is written into the project, and the notice still comes', async () => {
    mockSurgeLoads = false;
    const e = engine(() => notReady);
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await settle(SCAN_RETRY_DELAYS_MS[0]); // one retry ran, the next is pending
    expect(pool.status().waitingForPluginScan).toBe(true);
    mockProjectOpen = true;
    await pool.drain(); // the project switch's cleanup
    const writes = (): number[] => [e.getOrCreateScene, e.createTrack, e.loadPlugin, e.setSceneMute, e.setTrackMute, e.setTrackName].map((f) => f.mock.calls.length);
    const after = writes();
    expect(pool.status().waitingForPluginScan).toBe(true); // the notice-only check is pending
    await exhaust();
    // D-882: the user's project gets no __pool scene, no track, no plugin from the pool
    expect(writes()).toEqual(after);
    expect(pool.status()).toMatchObject({ gaveUp: true, size: 0, projectOpen: true });
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    mockProjectOpen = false;
  });

  it('a drain while waiting, the engine loads Surge by the time the budget runs out: no notice, still nothing written', async () => {
    mockSurgeLoads = true;
    const e = engine(() => notReady);
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await settle(SCAN_RETRY_DELAYS_MS[0]);
    mockProjectOpen = true;
    await pool.drain();
    const calls = e.getOrCreateScene.mock.calls.length + e.createTrack.mock.calls.length;
    await exhaust();
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(e.getOrCreateScene.mock.calls.length + e.createTrack.mock.calls.length).toBe(calls);
    mockProjectOpen = false;
    mockSurgeLoads = false;
  });

  it('with a project open, initialize and refill (a Rescan) build nothing in it', async () => {
    mockProjectOpen = true;
    const e = engine(() => ({ ok: true, data: 0 }));
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await pool.refill();
    for (const f of [e.getOrCreateScene, e.createTrack, e.loadPlugin, e.getTrackList]) expect(f).not.toHaveBeenCalled();
    expect(pool.status()).toMatchObject({ size: 0, projectOpen: true });
    mockProjectOpen = false;
  });

  it('a drain with nothing pending arms nothing (a full pool, or one that already gave up)', async () => {
    const e = engine(() => ({ ok: true, data: 0 }));
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await pool.drain();
    expect(pool.status().waitingForPluginScan).toBe(false);
  });

  it('installed but not loadable: the notice says so, with the engine\'s reason, and never says "not found"', async () => {
    mockSurgeInstalled = true;
    const e = engine(() => notReady);
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await exhaust();
    await settle(10);
    const shown = mockShowToast.mock.calls[0]![0] as { message: string; action: unknown };
    expect(shown.message).toMatch(/^Surge XT is installed but couldn't be loaded: Failed to load plugin: Surge XT/);
    expect(shown.message).toMatch(/Click Rescan to try again, or reinstall Surge XT\.$/);
    expect(shown.message).not.toMatch(/wasn't found/);
    expect(shown.action).toEqual({ label: 'Rescan', id: 'surge-rescan' });
    expect(pool.status().lastLoadError).toMatch(/Failed to load plugin: Surge XT/);
  });

  it('the words by cause', () => {
    expect(poolNoticeFor(false, 'anything')).toEqual({ title: POOL_GAVE_UP_TITLE, message: POOL_GAVE_UP_MESSAGE });
    expect(poolNoticeFor(true, null).message).toBe("Surge XT is installed but couldn't be loaded: the audio engine refused to load it. Click Rescan to try again, or reinstall Surge XT.");
    expect(poolNoticeFor(true, `${'x'.repeat(300)}`).message.length).toBeLessThan(260);
  });
});

describe('#613 (mac-b F1): a finished scan without Surge XT is told at once, never in silence', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetTrackPoolService();
    mockShowToast.mockClear();
    mockSurgeInstalled = false;
    mockProjectOpen = false;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('PLUGIN_NOT_FOUND after the scan (no retry is coming): the notice now, once, keyed to its slot', async () => {
    const e = engine(() => ({ ok: false, error: 'Failed to load plugin: Surge XT (not found)', errorCode: 'PLUGIN_NOT_FOUND' }));
    const pool = new TrackPoolService();
    await pool.initialize(e as never);
    await settle(10);
    expect(pool.status()).toMatchObject({ size: 0, gaveUp: true, waitingForPluginScan: false });
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ message: POOL_GAVE_UP_MESSAGE, key: 'surge-pool' }));
    await settle(200_000);
    expect(mockShowToast).toHaveBeenCalledTimes(1);
  });

  it('a pool that filled says nothing', async () => {
    const pool = new TrackPoolService();
    await pool.initialize(engine(() => ({ ok: true, data: 0 })) as never);
    await settle(200_000);
    expect(mockShowToast).not.toHaveBeenCalled();
  });
});

