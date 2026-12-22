import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';

function createMockCtx() {
  const startedOscs: Array<{ freq: number; startAt: number; stopAt: number }> = [];
  const startedNoise: Array<{ filterType: string; filterFreq: number; startAt: number; gain: number }> = [];
  const oscGains: Array<{ gain: number; startAt: number }> = [];

  let lastFilter: { type: string; freq: number } | null = null;
  let lastGain = 0;

  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => ({
      gain: {
        value: 1,
        setValueAtTime: jest.fn((v: number) => {
          lastGain = v;
        }),
        linearRampToValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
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
      const rec = { freq: 0, startAt: 0, stopAt: 0 };
      return {
        type: 'sine',
        frequency: {
          setValueAtTime: jest.fn((f: number) => {
            rec.freq = f;
          }),
          linearRampToValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        detune: { setValueAtTime: jest.fn(), connect: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn((when: number = 0) => {
          rec.startAt = when;
          startedOscs.push(rec);
          oscGains.push({ gain: lastGain, startAt: when });
        }),
        stop: jest.fn((when: number = 0) => {
          rec.stopAt = when;
        }),
        onended: null,
      };
    },
    createBufferSource: () => {
      return {
        buffer: null,
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn((when: number = 0) => {
          startedNoise.push({
            filterType: lastFilter?.type ?? '',
            filterFreq: lastFilter?.freq ?? 0,
            startAt: when,
            gain: lastGain,
          });
        }),
        stop: jest.fn(),
        onended: null,
      };
    },
    createBiquadFilter: () => {
      const f = { type: 'lowpass', freq: 0 };
      lastFilter = f;
      return {
        get type() {
          return f.type;
        },
        set type(v: string) {
          f.type = v;
        },
        frequency: {
          value: 1000,
          setValueAtTime: jest.fn((v: number) => {
            f.freq = v;
          }),
          linearRampToValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        Q: { value: 1, setValueAtTime: jest.fn() },
        gain: { value: 0 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
    },
  };

  return { ctx: ctx as unknown as AudioContext, startedOscs, startedNoise, oscGains };
}

describe('BrowserAudioEngine stored GM drum MIDI clip playback', () => {
  const engines: BrowserAudioEngine[] = [];

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.reset();
    }
  });

  it('plays the desktop sampler middle-C trigger using the drum role', async () => {
    const { ctx, startedOscs, startedNoise } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);
    const midiNotes = [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 0.25 }];
    engine.syncTracks(['kick', 'snare', 'hat', 'tom'].map(role => ({
      id: role, role, pluginId: '@signalsandsorcery/drum-generator', midiNotes,
    })));
    await engine.play();
    engine.stop();
    expect(startedOscs).toHaveLength(2);
    expect(startedNoise).toHaveLength(2);
    expect(midiNotes[0].pitch).toBe(60);
  });

  it('keeps 0-track Play 100% silent', async () => {
    const { ctx, startedOscs, startedNoise } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    engine.syncTracks([]);
    await engine.play();
    engine.stop();

    expect(startedOscs).toHaveLength(0);
    expect(startedNoise).toHaveLength(0);
  });

  it('plays stored GM drum MIDI hits (kick/snare/hat/tom) with velocity and sub-step timing', async () => {
    const { ctx, startedOscs, startedNoise } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const drumClip = {
      notes: [
        // Kick (36) at beat 0
        { pitch: 36, velocity: 127, startBeat: 0, durationBeats: 0.25 },
        // Snare (38) at beat 0.125 (sub-step offset = 0.0625s at 120 BPM)
        { note: 38, vel: 100, start: 0.125, duration: 0.25 },
        // Closed hat (42) at beat 0
        { midi: 42, velocity: 0.5, startBeat: 0, durationBeats: 0.25 },
        // Low-mid tom (45 -> 125 Hz) at beat 0
        { pitch: 45, velocity: 110, startBeat: 0, durationBeats: 0.25 },
      ],
    };

    const store = {
      listAllTracks: () => [
        {
          id: 'trk-drum-1',
          pluginId: 'drum-machine',
          sceneId: 'scene-1',
          role: 'drums',
          volume: 1.0,
          pan: 0,
          muted: false,
          soloed: false,
        },
      ],
      get: (pluginId: string, key: string, sceneId?: string | null) => {
        if (pluginId === 'drum-machine' && key === 'track:trk-drum-1:midi' && sceneId === 'scene-1') {
          return drumClip;
        }
        return null;
      },
    };

    engine.setTempo(120);
    engine.attachPluginStateStore(store);
    await engine.play();
    engine.stop();

    const kicks = startedOscs.filter((o) => Math.abs(o.freq - 140) < 1);
    const toms = startedOscs.filter((o) => Math.abs(o.freq - 125) < 1);
    const snares = startedNoise.filter((n) => n.filterType === 'bandpass' && n.filterFreq === 1800);
    const hats = startedNoise.filter((n) => n.filterType === 'highpass' && n.filterFreq === 7500);

    expect(kicks.length).toBeGreaterThanOrEqual(1);
    expect(toms.length).toBeGreaterThanOrEqual(1);
    expect(snares.length).toBeGreaterThanOrEqual(1);
    expect(hats.length).toBeGreaterThanOrEqual(1);
    // Verify sub-step timing offset for snare at beat 0.125 vs kick at beat 0
    expect(snares[0].startAt - kicks[0].startAt).toBeCloseTo(0.0625, 2);
  });

  it('stays completely silent when a drum track has no stored MIDI clip (no phantom groove)', async () => {
    const { ctx, startedOscs, startedNoise } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const store = {
      listAllTracks: () => [
        {
          id: 'trk-drum-empty',
          pluginId: 'drum-machine',
          sceneId: 'scene-1',
          role: 'drums',
          volume: 0.8,
          pan: 0,
          muted: false,
          soloed: false,
        },
      ],
      get: () => null,
    };

    engine.setTempo(120);
    engine.attachPluginStateStore(store);
    await engine.play();
    engine.stop();

    // No stored MIDI clip -> zero oscillators, zero noise sources
    expect(startedOscs).toHaveLength(0);
    expect(startedNoise).toHaveLength(0);
  });

  it('stays silent when a drum track with stored MIDI clip is muted (no fallback groove)', async () => {
    const { ctx, startedOscs, startedNoise } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    engine.syncTracks([
      {
        id: 'trk-drum-muted',
        pluginId: 'drum-machine',
        role: 'drums',
        volume: 1,
        pan: 0,
        muted: true,
        soloed: false,
        midiNotes: [{ pitch: 36, velocity: 127, startBeat: 0, durationBeats: 0.25 }],
      },
    ]);
    await engine.play();
    engine.stop();

    expect(startedOscs).toHaveLength(0);
    expect(startedNoise).toHaveLength(0);
  });
});
