import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { midiToFreq } from '../../../music-engine/music-theory-constants';

function createMockCtx() {
  const bufferSources: Array<{
    buffer: unknown;
    playbackRateVal: number;
    gainVal: number;
    startAt: number;
  }> = [];
  const startedOscs: Array<{ freq: number; startAt: number }> = [];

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
        setValueAtTime: jest.fn(),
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
      const rec = { freq: 0, startAt: 0 };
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
        }),
        stop: jest.fn(),
        onended: null,
      };
    },
    createBufferSource: () => {
      const rec = { buffer: null as unknown, playbackRateVal: 1, gainVal: 1, startAt: 0 };
      bufferSources.push(rec);
      return {
        get buffer() {
          return rec.buffer;
        },
        set buffer(v: unknown) {
          rec.buffer = v;
        },
        playbackRate: {
          value: 1,
          setValueAtTime: jest.fn((v: number) => {
            rec.playbackRateVal = v;
          }),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn((when: number = 0) => {
          rec.startAt = when;
        }),
        stop: jest.fn(),
        onended: null,
      };
    },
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

  return { ctx: ctx as unknown as AudioContext, bufferSources, startedOscs };
}

describe('BrowserAudioEngine sample-player hook with synth/drum fallback', () => {
  const engines: BrowserAudioEngine[] = [];

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.reset();
    }
  });

  it('plays cached drum AudioBuffer via playSample instead of synthesized kick oscillator', async () => {
    const { ctx, bufferSources, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const kickBuf = { tag: 'kick-sample' } as unknown as AudioBuffer;
    engine.attachSampleBufferResolver((key) => (key === 'kick' ? kickBuf : null));
    engine.syncTracks([
      {
        id: 'trk-drum-1',
        pluginId: 'drum-machine',
        role: 'drums',
        volume: 1,
        pan: 0,
        muted: false,
        soloed: false,
        midiNotes: [{ pitch: 36, velocity: 127, startBeat: 0, durationBeats: 0.25 }],
      },
    ]);

    await engine.play();
    engine.stop();

    expect(bufferSources.some((s) => s.buffer === kickBuf)).toBe(true);
    // Synthesized kick oscillator (140 Hz) should NOT fire for this cached hit
    expect(startedOscs.some((o) => Math.abs(o.freq - 140) < 1)).toBe(false);
  });

  it('plays cached synth AudioBuffer with pitch-derived playbackRate instead of poly synth', async () => {
    const { ctx, bufferSources, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const pianoBuf = { tag: 'piano-c4' } as unknown as AudioBuffer;
    engine.attachSampleBufferResolver((key) => (key === 'trk-keys' ? pianoBuf : null));
    engine.syncTracks([
      {
        id: 'trk-keys',
        pluginId: 'chord-pad',
        role: 'keys',
        volume: 0.9,
        pan: 0,
        muted: false,
        soloed: false,
        // MIDI 72 (C5) = +1 octave -> playbackRate = 2.0
        midiNotes: [{ pitch: 72, velocity: 100, startBeat: 0, durationBeats: 0.5 }],
      },
    ]);

    await engine.play();
    engine.stop();

    const hits = bufferSources.filter((s) => s.buffer === pianoBuf);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].playbackRateVal).toBeCloseTo(2.0, 2);
    // Should not fall back to poly synth C5 oscillator
    expect(startedOscs.some((o) => Math.abs(o.freq - midiToFreq(72)) < 0.5)).toBe(false);
  });

  it('falls back to synthesized GM drum / Web Poly Synth when no sample buffer is cached', async () => {
    const { ctx, bufferSources, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    engine.attachSampleBufferResolver(() => null);
    engine.syncTracks([
      {
        id: 'trk-drum-fallback',
        pluginId: 'drum-machine',
        role: 'drums',
        volume: 1,
        pan: 0,
        muted: false,
        soloed: false,
        midiNotes: [{ pitch: 36, velocity: 127, startBeat: 0, durationBeats: 0.25 }],
      },
      {
        id: 'trk-lead-fallback',
        pluginId: 'melody-maker',
        role: 'lead',
        volume: 0.9,
        pan: 0,
        muted: false,
        soloed: false,
        midiNotes: [{ pitch: 64, velocity: 110, startBeat: 0, durationBeats: 0.5 }],
      },
    ]);

    await engine.play();
    engine.stop();

    expect(bufferSources).toHaveLength(0);
    expect(startedOscs.some((o) => Math.abs(o.freq - 140) < 1)).toBe(true);
    expect(startedOscs.some((o) => Math.abs(o.freq - midiToFreq(64)) < 0.5)).toBe(true);
  });

  it('stays 100% silent on 0 tracks even when sample buffer resolver returns a buffer', async () => {
    const { ctx, bufferSources, startedOscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    const kickBuf = { tag: 'kick-sample' } as unknown as AudioBuffer;
    engine.attachSampleBufferResolver(() => kickBuf);
    engine.syncTracks([]);

    await engine.play();
    engine.stop();

    expect(bufferSources).toHaveLength(0);
    expect(startedOscs).toHaveLength(0);
  });
});
