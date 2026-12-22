import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';

function makeMockContext(initialState: string = 'suspended') {
  const createdOscs: Array<{
    type: string;
    frequency: { setValueAtTime: jest.Mock; exponentialRampToValueAtTime: jest.Mock };
    connect: jest.Mock;
    disconnect: jest.Mock;
    start: jest.Mock;
    stop: jest.Mock;
    onended: (() => void) | null;
  }> = [];
  const createdGains: Array<{
    gain: { value: number; setValueAtTime: jest.Mock; exponentialRampToValueAtTime: jest.Mock };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];
  const createdPanners: Array<{
    pan: { value: number };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];
  const createdFilters: Array<{
    type: string;
    frequency: { setValueAtTime: jest.Mock };
    connect: jest.Mock;
    disconnect: jest.Mock;
  }> = [];
  const createdBuffers: Array<{
    buffer: unknown;
    connect: jest.Mock;
    disconnect: jest.Mock;
    start: jest.Mock;
    stop: jest.Mock;
    onended: (() => void) | null;
  }> = [];

  const ctx = {
    state: initialState,
    currentTime: 0,
    sampleRate: 44100,
    destination: {},
    resume: jest.fn(async () => {
      ctx.state = 'running';
    }),
    close: jest.fn(async () => {
      ctx.state = 'closed';
    }),
    createGain: jest.fn(() => {
      const g = {
        gain: {
          value: 1,
          setValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      createdGains.push(g);
      return g;
    }),
    createStereoPanner: jest.fn(() => {
      const p = {
        pan: { value: 0 },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      createdPanners.push(p);
      return p;
    }),
    createChannelSplitter: jest.fn(() => ({
      connect: jest.fn(),
      disconnect: jest.fn(),
    })),
    createAnalyser: jest.fn(() => ({
      fftSize: 256,
      getFloatTimeDomainData: jest.fn(),
    })),
    createBuffer: jest.fn((_ch: number, len: number) => ({
      getChannelData: () => new Float32Array(len),
    })),
    createOscillator: jest.fn(() => {
      const o = {
        type: 'sine',
        frequency: {
          setValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      createdOscs.push(o);
      return o;
    }),
    createBufferSource: jest.fn(() => {
      const b = {
        buffer: null as unknown,
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      createdBuffers.push(b);
      return b;
    }),
    createBiquadFilter: jest.fn(() => {
      const f = {
        type: 'lowpass',
        frequency: { setValueAtTime: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      createdFilters.push(f);
      return f;
    }),
  };

  return {
    ctx,
    createdOscs,
    createdGains,
    createdPanners,
    createdFilters,
    createdBuffers,
  };
}

describe('BrowserAudioEngine mobile/Safari unlock & node lifecycle', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resumes iOS Safari interrupted AudioContext and recreates closed AudioContext', async () => {
    const first = makeMockContext('interrupted');
    const second = makeMockContext('suspended');
    let call = 0;
    const engine = new BrowserAudioEngine(() => {
      call += 1;
      return (call === 1 ? first.ctx : second.ctx) as unknown as AudioContext;
    });

    const res1 = await engine.resume();
    expect(first.ctx.resume).toHaveBeenCalledTimes(1);
    expect(res1).toBe('running');

    // Simulate OS closing the context
    first.ctx.state = 'closed';
    const res2 = await engine.resume();
    expect(call).toBe(2);
    expect(second.ctx.resume).toHaveBeenCalledTimes(1);
    expect(res2).toBe('running');

    engine.reset();
  });

  it('falls back to window.webkitAudioContext when window.AudioContext is missing', () => {
    const win = window as unknown as {
      AudioContext?: unknown;
      webkitAudioContext?: unknown;
    };
    const origAC = win.AudioContext;
    const origWebkit = win.webkitAudioContext;
    const mock = makeMockContext('suspended');
    const webkitCtor = jest.fn(() => mock.ctx);

    try {
      delete win.AudioContext;
      win.webkitAudioContext = webkitCtor;

      const engine = new BrowserAudioEngine();
      const ctx = engine.ensureContext();
      expect(webkitCtor).toHaveBeenCalledTimes(1);
      expect(ctx).toBe(mock.ctx);
      engine.reset();
    } finally {
      if (origAC !== undefined) win.AudioContext = origAC;
      else delete win.AudioContext;
      if (origWebkit !== undefined) win.webkitAudioContext = origWebkit;
      else delete win.webkitAudioContext;
    }
  });

  it('disconnects oscillator, filter, gain, and panner nodes on natural onended and on stop()', async () => {
    const mock = makeMockContext('suspended');
    const engine = new BrowserAudioEngine(() => mock.ctx as unknown as AudioContext);
    engine.syncTracks([
      {
        id: 'trk-1',
        pluginId: 'drum-machine',
        role: 'drums',
        volume: 0.9,
        pan: 0.25,
        midiNotes: [
          { pitch: 36, velocity: 110, startBeat: 0, durationBeats: 0.25 },
          { pitch: 42, velocity: 100, startBeat: 0, durationBeats: 0.25 },
        ],
      },
    ]);

    await engine.play();

    // Baseline gains: voiceBus, masterGain, masterOutTap, the scene's fader, the panel's bus and the track's input (6) + per-voice gains
    expect(mock.createdOscs.length).toBeGreaterThanOrEqual(1);
    expect(mock.createdBuffers.length).toBeGreaterThanOrEqual(1);
    expect(mock.createdPanners.length).toBeGreaterThanOrEqual(1);

    // Natural onended on first oscillator disconnects its osc, gain, and panner
    const osc0 = mock.createdOscs[0];
    const gainForOsc0 = mock.createdGains[6]; // after the 6 baseline gains
    const pannerForOsc0 = mock.createdPanners[1]; // after masterPan
    osc0.onended?.();
    expect(osc0.disconnect).toHaveBeenCalledTimes(1);
    expect(gainForOsc0.disconnect).toHaveBeenCalledTimes(1);
    expect(pannerForOsc0.disconnect).toHaveBeenCalledTimes(1);

    // stop() stops & disconnects remaining active sources, filters, gains, and panners
    engine.stop();
    for (const b of mock.createdBuffers) {
      expect(b.stop).toHaveBeenCalledWith(0);
      expect(b.disconnect).toHaveBeenCalled();
    }
    for (const f of mock.createdFilters) {
      expect(f.disconnect).toHaveBeenCalled();
    }
    expect(engine.getState().playing).toBe(false);
    engine.reset();
  });
});
