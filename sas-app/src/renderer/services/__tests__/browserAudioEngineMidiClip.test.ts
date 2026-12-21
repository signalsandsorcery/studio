import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { midiToFreq } from '../../../music-engine/music-theory-constants';

function createMockCtx() {
  const startedOscs: Array<{
    type: string;
    freq: number;
    startAt: number;
    stopAt: number;
  }> = [];
  const gainRamps: Array<{ value: number; time: number }> = [];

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
        setValueAtTime: jest.fn((v: number, t: number) => {
          gainRamps.push({ value: v, time: t });
        }),
        linearRampToValueAtTime: jest.fn((v: number, t: number) => {
          gainRamps.push({ value: v, time: t });
        }),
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
      const rec = { type: 'sine', freq: 440, startAt: 0, stopAt: 0 };
      const node = {
        get type() {
          return rec.type;
        },
        set type(v: string) {
          rec.type = v;
        },
        frequency: {
          setValueAtTime: jest.fn((f: number) => {
            rec.freq = f;
          }),
          linearRampToValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        detune: {
          setValueAtTime: jest.fn(),
          connect: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn((when = 0) => {
          rec.startAt = when;
          startedOscs.push(rec);
        }),
        stop: jest.fn((when = 0) => {
          rec.stopAt = when;
        }),
        onended: null,
      };
      return node;
    },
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
      frequency: {
        value: 1000,
        setValueAtTime: jest.fn(),
        linearRampToValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
      },
      Q: { value: 1, setValueAtTime: jest.fn() },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };

  return { ctx: ctx as unknown as AudioContext, startedOscs, gainRamps };
}

describe('BrowserAudioEngine stored MIDI clip playback via browserPolySynth', () => {
  const engines: BrowserAudioEngine[] = [];

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.reset();
    }
  });

  it('keeps 0-track Play 100% silent even with chord progression set', async () => {
    const { ctx, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    engine.setChordProgression(['Cmaj7', 'Am7']);
    engine.syncTracks([]);
    await engine.play();
    engine.stop();

    expect(startedOscs).toHaveLength(0);
  });

  it('schedules actual stored MIDI notes (pitch, velocity, start beat, duration) through track preset', async () => {
    const { ctx, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const clipData = {
      notes: [
        // Beat 0, MIDI 64 (E4), velocity 127 (full), duration 0.5 beats (0.25s at 120 BPM)
        { pitch: 64, velocity: 127, startBeat: 0, durationBeats: 0.5 },
        // Beat 0.125 (sub-step offset inside step 0!), MIDI 67 (G4), velocity 64
        { note: 67, vel: 64, start: 0.125, duration: 0.25 },
      ],
    };

    const store = {
      listAllTracks: () => [
        {
          id: 'trk-lead-1',
          pluginId: 'melody-maker',
          sceneId: 'scene-1',
          role: 'lead',
          volume: 0.9,
          pan: 0,
          muted: false,
          soloed: false,
          meta: { presetId: 'lead-bright' },
        },
      ],
      get: (pluginId: string, key: string, sceneId?: string | null) => {
        if (pluginId === 'melody-maker' && key === 'track:trk-lead-1:midi' && sceneId === 'scene-1') {
          return clipData;
        }
        return null;
      },
    };

    engine.setTempo(120);
    engine.attachPluginStateStore(store);
    await engine.play();
    engine.stop();

    const expectedE4 = midiToFreq(64);
    const expectedG4 = midiToFreq(67);
    const e4Hits = startedOscs.filter((o) => Math.abs(o.freq - expectedE4) < 0.5);
    const g4Hits = startedOscs.filter((o) => Math.abs(o.freq - expectedG4) < 0.5);

    expect(e4Hits.length).toBeGreaterThanOrEqual(1);
    expect(g4Hits.length).toBeGreaterThanOrEqual(1);
    // Verify sub-step offset: G4 starts 0.125 beats = 0.0625s after E4 at 120 BPM
    expect(g4Hits[0].startAt - e4Hits[0].startAt).toBeCloseTo(0.0625, 2);
  });

  it('falls back to chord-derived synthesis when a synth track has no stored MIDI clip', async () => {
    const { ctx, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const store = {
      listAllTracks: () => [
        {
          id: 'trk-pad-1',
          pluginId: 'chord-pad',
          sceneId: 'scene-1',
          role: 'pad',
          volume: 0.8,
          pan: 0,
          muted: false,
          soloed: false,
          meta: { presetId: 'pad-warm' },
        },
      ],
      get: () => null,
    };

    engine.setTempo(120);
    engine.setChordProgression(['Cmaj7']);
    engine.attachPluginStateStore(store);
    await engine.play();
    engine.stop();

    // Cmaj7 root C4 (60) or C3 (48) should be scheduled by the fallback pad voice
    const cNotes = [midiToFreq(48), midiToFreq(60)];
    const hasChordVoice = startedOscs.some((o) =>
      cNotes.some((f) => Math.abs(o.freq - f) < 1.0),
    );
    expect(hasChordVoice).toBe(true);
  });

  it('stays silent for muted synth track with stored MIDI clip', async () => {
    const { ctx, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    engine.syncTracks([
      {
        id: 'trk-muted',
        pluginId: 'melody-maker',
        role: 'lead',
        volume: 1,
        pan: 0,
        muted: true,
        soloed: false,
        midiNotes: [{ pitch: 72, velocity: 100, startBeat: 0, durationBeats: 0.5 }],
      },
    ]);
    await engine.play();
    engine.stop();

    expect(startedOscs).toHaveLength(0);
  });
});
