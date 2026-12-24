import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { BrowserPluginStateStore } from '../browserPluginState';

function createMockCtx() {
  const oscNodes: Array<{ start: jest.Mock; stop: jest.Mock; disconnect: jest.Mock }> = [];
  const bufferNodes: Array<{ start: jest.Mock; stop: jest.Mock; disconnect: jest.Mock }> = [];
  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => ({
      gain: {
        value: 1, setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn(),
        cancelScheduledValues: jest.fn(), linearRampToValueAtTime: jest.fn(),
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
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
    createOscillator: () => {
      const o = {
        type: 'sine',
        frequency: { setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      oscNodes.push(o);
      return o;
    },
    createBufferSource: () => {
      const s = {
        buffer: null,
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      bufferNodes.push(s);
      return s;
    },
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 350, setValueAtTime: jest.fn() },
      Q: { value: 1 },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };
  return { ctx, oscNodes, bufferNodes };
}

describe('BrowserAudioEngine live pluginHost track sync', () => {
  const pluginId = '@signalsandsorcery/drum-generator';
  const sceneId = 'scene-1';

  beforeEach(() => {
    localStorage.clear();
  });

  it('syncs added, soloed, muted, and deleted tracks from BrowserPluginStateStore on play()', async () => {
    const store = new BrowserPluginStateStore();
    const kick = (
      store.invoke(pluginId, 'createTrack', [{ name: 'Kick', role: 'kicks' }], sceneId).result as {
        id: string;
      }
    ).id;
    const hat = (
      store.invoke(pluginId, 'createTrack', [{ name: 'Hat', role: 'hats' }], sceneId).result as {
        id: string;
      }
    ).id;

    // Give both tracks real stored MIDI clips (empty tracks stay silent — no phantom groove)
    store.save(
      pluginId,
      `track:${kick}:midi`,
      [{ pitch: 36, velocity: 110, startBeat: 0, durationBeats: 0.25 }],
      sceneId,
    );
    store.save(
      pluginId,
      `track:${hat}:midi`,
      [{ pitch: 42, velocity: 100, startBeat: 0, durationBeats: 0.25 }],
      sceneId,
    );

    // Solo kick in plugin store -> hat is soloed-out
    store.invoke(pluginId, 'setTrackSolo', [kick, true], sceneId);

    const { ctx, oscNodes, bufferNodes } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);
    engine.attachPluginStateStore(store);

    await engine.play();
    expect(oscNodes.length).toBeGreaterThanOrEqual(1);
    expect(bufferNodes.length).toBe(0);
    engine.stop();

    // Mute kick too -> all voices silent on next play()
    store.invoke(pluginId, 'setTrackMute', [kick, true], sceneId);
    const oscBeforeMute = oscNodes.length;
    await engine.play();
    expect(oscNodes.length).toBe(oscBeforeMute);
    expect(bufferNodes.length).toBe(0);
    engine.stop();

    // Delete both tracks -> stays silent on play() (no phantom groove with 0 tracks)
    store.invoke(pluginId, 'deleteTrack', [kick], sceneId);
    store.invoke(pluginId, 'deleteTrack', [hat], sceneId);
    const oscBeforeEmpty = oscNodes.length;
    const bufBeforeEmpty = bufferNodes.length;
    await engine.play();
    expect(oscNodes.length).toBe(oscBeforeEmpty);
    expect(bufferNodes.length).toBe(bufBeforeEmpty);
    engine.stop();
  });

  it('keeps AudioContext lazy/optional when unavailable', async () => {
    const store = new BrowserPluginStateStore();
    store.invoke(pluginId, 'createTrack', [{ name: 'Kick', role: 'kicks' }], sceneId);
    const engine = new BrowserAudioEngine(() => null);
    engine.attachPluginStateStore(store);
    expect(await engine.play()).toEqual({ success: false, state: 'unsupported', error: 'This browser cannot play audio (no Web Audio support).' });
  });

  it('wires attachPluginStateStore and syncTracks into browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain('audioEngine.attachPluginStateStore(getBrowserPluginStateStore())');
    expect(src).toContain('audioEngine.syncTracks(getBrowserPluginStateStore().listAllTracks())');
  });
});
