import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { BrowserPluginStateStore } from '../browserPluginState';

function createMockCtx() {
  const oscNodes: Array<{ start: jest.Mock; stop: jest.Mock }> = [];
  const bufferNodes: Array<{ start: jest.Mock; stop: jest.Mock }> = [];
  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => ({
      gain: { value: 1, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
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
        detune: { setValueAtTime: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null,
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
        onended: null,
      };
      bufferNodes.push(s);
      return s;
    },
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 350, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
      Q: { value: 1, setValueAtTime: jest.fn() },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };
  return { ctx, oscNodes, bufferNodes };
}

describe('MIDI clip playback persistence after Drum/Bass Create & reload', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('stays silent with 0 tracks, plays after Drum/Bass Create, and keeps playing after reload', async () => {
    const store = new BrowserPluginStateStore();
    const { ctx: ctx1, oscNodes: osc1, bufferNodes: buf1 } = createMockCtx();
    const engine1 = new BrowserAudioEngine(() => ctx1 as unknown as AudioContext);
    engine1.attachPluginStateStore(store);

    // 0 tracks -> silent on play
    await engine1.play();
    expect(osc1.length).toBe(0);
    expect(buf1.length).toBe(0);
    engine1.stop();

    // Create Drum Kick + Bass track + persist MIDI notes
    const drumId = (
      store.invoke('@signalsandsorcery/drum-generator', 'createTrack', [{ name: 'Kick', role: 'kicks' }], 'scene-1')
        .result as { id: string }
    ).id;
    store.invoke(
      '@signalsandsorcery/drum-generator',
      'setSceneData',
      ['scene-1', `track:${drumId}:midi`, { notes: [{ pitch: 36, startBeat: 0, durationBeats: 0.25, velocity: 110 }] }],
      'scene-1',
    );
    const bassId = (
      store.invoke('@signalsandsorcery/bass', 'createTrack', [{ name: 'Sub Bass', role: 'bass' }], 'scene-1')
        .result as { id: string }
    ).id;
    store.invoke(
      '@signalsandsorcery/bass',
      'setSceneData',
      ['scene-1', `track:${bassId}:midi`, { notes: [{ pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100 }] }],
      'scene-1',
    );

    // Immediate play works
    await engine1.play();
    expect(osc1.length).toBeGreaterThanOrEqual(1);
    engine1.stop();

    // Simulate page reload: fresh BrowserPluginStateStore + fresh BrowserAudioEngine
    const reloadedStore = new BrowserPluginStateStore();
    const { ctx: ctx2, oscNodes: osc2 } = createMockCtx();
    const reloadedEngine = new BrowserAudioEngine(() => ctx2 as unknown as AudioContext);
    reloadedEngine.attachPluginStateStore(reloadedStore);

    expect(
      (reloadedStore.invoke('@signalsandsorcery/drum-generator', 'readMidiNotes', [drumId], 'scene-1').result as {
        notes: unknown[];
      }).notes.length,
    ).toBe(1);
    expect(
      (reloadedStore.invoke('@signalsandsorcery/bass', 'readMidiNotes', [bassId], 'scene-1').result as {
        notes: unknown[];
      }).notes.length,
    ).toBe(1);

    await reloadedEngine.play();
    expect(osc2.length).toBeGreaterThanOrEqual(1);
    reloadedEngine.stop();
  });

  it('syncs tracks and resolves existingTrack.sceneId in writeMidiClip', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain('existingTrack?.sceneId');
    expect(src).toContain('audioEngine.syncTracks(stateStore.listAllTracks())');
  });
});
