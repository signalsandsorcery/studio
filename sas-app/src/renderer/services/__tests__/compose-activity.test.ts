/**
 * @jest-environment jsdom
 *
 * S-222 (D-094): Compose's background polls while the arrangement plays. The panels' ~30 Hz meter
 * polls are answered locally (Compose is gated silent, so its meters read the floor); "is any track
 * soloed?", asked by every panel after every trackStateChanged, is one shared engine read per burst.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;
const mockInvoke = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: jest.fn() } };

import { coalesced, composeMetersPaused, setArrangementPlaying } from '../compose-activity';
import { RendererPluginHost } from '../renderer-plugin-host';

describe('coalesced', () => {
  it('one read in flight serves every caller; its answer is reused for the window, then read again', async () => {
    let clock = 0;
    let n = 0;
    const read = jest.fn(async () => {
      n += 1;
      return n;
    });
    const get = coalesced(read, 100, () => clock);
    const [a, b, c] = await Promise.all([get(), get(), get()]);
    expect([a, b, c]).toEqual([1, 1, 1]);
    expect(read).toHaveBeenCalledTimes(1);
    clock += 50;
    expect(await get()).toBe(1); // reused
    clock += 100;
    expect(await get()).toBe(2); // stale: read again
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a failed read is not cached', async () => {
    let fail = true;
    const get = coalesced(async () => {
      if (fail) throw new Error('engine busy');
      return true;
    }, 100);
    await expect(get()).rejects.toThrow('engine busy');
    fail = false;
    await expect(get()).resolves.toBe(true);
  });
});

describe('RendererPluginHost under the arrangement', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    setArrangementPlaying(false);
  });
  afterEach(() => setArrangementPlaying(false));

  it('while the arrangement plays, the meter poll answers locally — no IPC; it resumes when it stops', async () => {
    const host = new RendererPluginHost('@signalsandsorcery/synth-generator');
    mockInvoke.mockResolvedValue([{ trackId: 't1', peakDb: -12 }]);
    setArrangementPlaying(true);
    expect(composeMetersPaused()).toBe(true);
    expect(await host.getTrackLevels()).toEqual([]);
    expect(mockInvoke).not.toHaveBeenCalled();
    setArrangementPlaying(false);
    expect(await host.getTrackLevels()).toEqual([{ trackId: 't1', peakDb: -12 }]);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('every panel asking "any solo?" at once costs one engine read', async () => {
    const drums = new RendererPluginHost('@signalsandsorcery/drum-generator');
    const synth = new RendererPluginHost('@signalsandsorcery/synth-generator');
    const keys = new RendererPluginHost('@signalsandsorcery/instrument-generator');
    let release: (v: boolean) => void = () => undefined;
    mockInvoke.mockImplementation(() => new Promise<boolean>((r) => { release = r; }));
    const answers = Promise.all([drums.isAnySoloActive(), synth.isAnySoloActive(), keys.isAnySoloActive()]);
    release(true);
    expect(await answers).toEqual([true, true, true]);
    expect(mockInvoke.mock.calls.filter((c) => c[1] === 'isAnySoloActive')).toHaveLength(1);
  });
});
