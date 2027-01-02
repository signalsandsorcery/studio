import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { BrowserMasterFxStore } from '../browserMasterFx';
import type { StorageLike } from '../browserProjectPersistence';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

describe('BrowserAudioEngine + BrowserMasterFxStore integration', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevWindow = g.window;

  afterEach(() => {
    g.window = prevWindow;
  });

  it('lazily attaches Master FX graph on ensureContext(), syncs mutations, handles suspended ctx, and detaches on reset()', async () => {
    const createdNodes: Array<{ kind: string; connect: jest.Mock; disconnect: jest.Mock }> = [];
    const mockDest = { id: 'ctx-destination' };
    const closeMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const resumeMock = jest.fn<() => Promise<void>>().mockRejectedValue(new Error('gesture required'));

    const mockCtx = {
      state: 'suspended' as AudioContextState,
      sampleRate: 48000,
      currentTime: 0,
      destination: mockDest,
      resume: resumeMock,
      close: closeMock,
      createGain: () => {
        const n = {
          kind: 'gain',
          gain: { value: 1, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn(), cancelScheduledValues: jest.fn() },
          connect: jest.fn(),
          disconnect: jest.fn(),
        };
        createdNodes.push(n);
        return n;
      },
      createStereoPanner: () => ({
        pan: { value: 0, setValueAtTime: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
      }),
      createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
      createAnalyser: () => ({
        fftSize: 256,
        getFloatTimeDomainData: jest.fn(),
        connect: jest.fn(),
        disconnect: jest.fn(),
      }),
      createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
      createBiquadFilter: () => {
        const n = {
          kind: 'biquad',
          type: 'lowpass',
          frequency: { value: 350 },
          Q: { value: 1 },
          gain: { value: 0 },
          connect: jest.fn(),
          disconnect: jest.fn(),
        };
        createdNodes.push(n);
        return n;
      },
      createDynamicsCompressor: () => {
        const n = {
          kind: 'comp',
          threshold: { value: -24 },
          knee: { value: 30 },
          ratio: { value: 12 },
          attack: { value: 0.003 },
          release: { value: 0.25 },
          connect: jest.fn(),
          disconnect: jest.fn(),
        };
        createdNodes.push(n);
        return n;
      },
    };

    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const engine = new BrowserAudioEngine(() => mockCtx as unknown as AudioContext);
      const store = new BrowserMasterFxStore(new MemoryStorage());
      store.loadFx('web-eq-3band');
      engine.attachMasterFxStore(store);

      // Before user gesture, AudioContext is not created yet.
      expect(createdNodes).toHaveLength(0);

      // Suspended resume lazily creates AudioContext and attaches the 3-band EQ (3 biquads) without console errors.
      const state = await engine.resume();
      expect(state).toBe('suspended');
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      const built = (kind: string): number => createdNodes.filter((node) => node.kind === kind).length;
      expect([built('biquad'), built('comp')]).toEqual([3, 0]);

      // Live mutation: the chain is built again with a limiter.
      expect(store.loadFx('web-limiter').success).toBe(true);
      expect([built('biquad'), built('comp')]).toEqual([6, 1]);

      // Reset detaches FX graph and closes AudioContext cleanly.
      engine.reset();
      expect(closeMock).toHaveBeenCalledTimes(1);
      const before = createdNodes.length;
      expect(store.setFxEnabled('web-limiter', false).success).toBe(true);
      expect(createdNodes).toHaveLength(before);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
