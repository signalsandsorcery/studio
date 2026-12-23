import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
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

function createMockCtx() {
  const gainNodes: Array<{
    gain: { value: number; setValueAtTime: jest.Mock; linearRampToValueAtTime: jest.Mock; exponentialRampToValueAtTime: jest.Mock };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];

  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => {
      const g = {
        gain: {
          value: 1,
          setValueAtTime: jest.fn(),
          cancelScheduledValues: jest.fn(),
          linearRampToValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      gainNodes.push(g);
      return g;
    },
    createStereoPanner: () => ({
      pan: { value: 0, setValueAtTime: jest.fn(), cancelScheduledValues: jest.fn(), linearRampToValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
    createAnalyser: () => ({
      fftSize: 256,
      getFloatTimeDomainData: (buf: Float32Array) => {
        buf.fill(0.5);
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
    createOscillator: () => ({
      type: 'sine',
      frequency: { setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
      detune: { setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBufferSource: () => ({
      buffer: null,
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 350, setValueAtTime: jest.fn() },
      Q: { value: 1 },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createDynamicsCompressor: () => ({
      threshold: { value: -24 },
      knee: { value: 30 },
      ratio: { value: 12 },
      attack: { value: 0.003 },
      release: { value: 0.25 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };

  return { ctx, gainNodes };
}

describe('MasterStrip -> BrowserAudioEngine & BrowserMasterFxStore wiring', () => {
  it('propagates Master volume/mute, returns dB levels, and toggles FX bypass', async () => {
    const { ctx, gainNodes } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);
    const store = new BrowserMasterFxStore(new MemoryStorage());
    engine.attachMasterFxStore(store);

    // Load limiter FX before play
    expect(store.loadFx('web-limiter').success).toBe(true);
    await engine.play();

    // gainNodes[0] = voiceBus, gainNodes[1] = masterGain
    const masterGain = gainNodes[1];
    expect(engine.setMasterVolume(0.45)).toEqual({ success: true, volume: 0.45 });
    expect(masterGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(Math.fround(0.45), expect.any(Number));

    // Mute sets gain to 0; unmute restores 0.45 (not hardcoded 0.85)
    expect(engine.setMuted(true)).toEqual({ success: true, muted: true });
    expect(masterGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expect.any(Number));
    expect(engine.getLevels()).toEqual(
      expect.objectContaining({ leftDb: -96, rightDb: -96, active: false }),
    );

    expect(engine.setMuted(false)).toEqual({ success: true, muted: false });
    expect(masterGain.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(Math.fround(0.45), expect.any(Number));
    expect(engine.getLevels().active).toBe(true);
    // The meter moves like Core's: the RMS is smoothed over 300 ms of audio time, so a steady signal reads its
    // level once it has settled, not on the first read.
    ctx.currentTime += 6;
    const liveLevels = engine.getLevels();
    expect(liveLevels.active).toBe(true);
    expect(liveLevels.leftDb).toBeCloseTo(20 * Math.log10(0.5), 3);

    // FX bypass toggle: enabled -> 1 node, disabled -> bypass GainNode (enabled: false), re-enabled -> DynamicsCompressorNode
    expect(store.syncAudioChain()).toEqual({ applied: true, nodeCount: 1 });
    const gainsBeforeBypass = gainNodes.length;
    expect(store.setFxEnabled(0, false).success).toBe(true);
    expect(store.listFx().fx[0].enabled).toBe(false);
    expect(gainNodes.length).toBeGreaterThan(gainsBeforeBypass);
    expect(store.setFxEnabled(0, true).success).toBe(true);
    expect(store.listFx().fx[0].enabled).toBe(true);
    expect(store.syncAudioChain()).toEqual({ applied: true, nodeCount: 1 });

    engine.stop();
  });

  it('exposes setMasterVolume, setMasterMute, and masterMonitor in browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain('setMasterVolume: async (volume: number) => audioEngine.setMasterVolume(volume)');
    expect(src).toContain('setMasterMute: async (muted: boolean) => audioEngine.setMuted(muted)');
    expect(src).toContain('getLevels: async () => audioEngine.getLevels()');
    expect(src).toContain('setFxEnabled: async (idOrIndex: string | number, enabled: boolean)');
  });
});
