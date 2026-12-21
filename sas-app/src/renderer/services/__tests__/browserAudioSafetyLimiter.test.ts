import { BrowserAudioEngine } from '../browserAudioEngine';

function makeMockAudioContext(withCompressor: boolean) {
  const connections: Array<{ from: string; to: string }> = [];
  let gainCount = 0;
  let compressorNode: {
    threshold: { value: number };
    knee: { value: number };
    ratio: { value: number };
    attack: { value: number };
    release: { value: number };
    connect: (dest: { __id?: string }) => unknown;
    __id: string;
  } | null = null;

  const makeNode = (id: string) => ({
    __id: id,
    connect: jest.fn((dest: { __id?: string }) => {
      connections.push({ from: id, to: dest?.__id ?? 'unknown' });
      return dest;
    }),
    disconnect: jest.fn(),
  });

  const ctx: Record<string, unknown> = {
    state: 'running',
    sampleRate: 44100,
    currentTime: 0,
    destination: { __id: 'destination' },
    createGain: jest.fn(() => {
      gainCount += 1;
      const names = ['voiceBus', 'masterGain', 'masterOutTap'];
      return {
        ...makeNode(names[gainCount - 1] ?? `gain-${gainCount}`),
        gain: {
          value: 1,
          setValueAtTime: jest.fn(),
          linearRampToValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
      };
    }),
    createStereoPanner: jest.fn(() => ({
      ...makeNode('masterPan'),
      pan: { value: 0, setValueAtTime: jest.fn() },
    })),
    createChannelSplitter: jest.fn(() => makeNode('splitter')),
    createAnalyser: jest.fn(() => ({
      ...makeNode('analyser'),
      fftSize: 256,
      getFloatTimeDomainData: jest.fn((buf: Float32Array) => {
        for (let i = 0; i < buf.length; i += 1) {
          buf[i] = 0.72 * Math.sin(i * 0.25);
        }
      }),
    })),
    createOscillator: jest.fn(() => ({
      ...makeNode('osc'),
      type: 'sine',
      frequency: { value: 440, setValueAtTime: jest.fn(), exponentialRampToValueAtTime: jest.fn() },
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    })),
    createBufferSource: jest.fn(() => ({
      ...makeNode('bufSrc'),
      buffer: null,
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    })),
    createBiquadFilter: jest.fn(() => ({
      ...makeNode('filter'),
      type: 'lowpass',
      Q: { value: 1, setValueAtTime: jest.fn() },
      frequency: {
        value: 1000,
        setValueAtTime: jest.fn(),
        linearRampToValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
      },
    })),
    resume: jest.fn(async () => {}),
    createBuffer: jest.fn((_c: number, len: number) => ({
      getChannelData: () => new Float32Array(len),
    })),
    close: jest.fn(async () => {}),
  };

  if (withCompressor) {
    ctx.createDynamicsCompressor = jest.fn(() => {
      compressorNode = {
        ...makeNode('masterLimiter'),
        threshold: { value: -24 },
        knee: { value: 30 },
        ratio: { value: 12 },
        attack: { value: 0.003 },
        release: { value: 0.25 },
      };
      return compressorNode;
    });
  }

  return {
    ctx: ctx as unknown as AudioContext,
    connections,
    getCompressor: () => compressorNode,
  };
}

describe('BrowserAudioEngine master safety DynamicsCompressorNode limiter', () => {
  it('inserts transparent safety limiter with exact parameters before splitter and masterOutTap', () => {
    const mock = makeMockAudioContext(true);
    const engine = new BrowserAudioEngine(() => mock.ctx);
    const ctx = engine.ensureContext();
    expect(ctx).toBe(mock.ctx);

    const limiter = mock.getCompressor();
    expect(limiter).not.toBeNull();
    expect(limiter!.threshold.value).toBe(-3);
    expect(limiter!.knee.value).toBe(6);
    expect(limiter!.ratio.value).toBe(12);
    expect(limiter!.attack.value).toBe(0.003);
    expect(limiter!.release.value).toBe(0.12);

    expect(mock.connections).toContainEqual({ from: 'masterGain', to: 'masterLimiter' });
    expect(mock.connections).toContainEqual({ from: 'masterLimiter', to: 'splitter' });
    expect(mock.connections).toContainEqual({ from: 'masterLimiter', to: 'masterOutTap' });
    expect(mock.connections).toContainEqual({ from: 'masterOutTap', to: 'destination' });

    engine.reset();
  });

  it('gracefully skips limiter when createDynamicsCompressor is absent', () => {
    const mock = makeMockAudioContext(false);
    const engine = new BrowserAudioEngine(() => mock.ctx);
    expect(() => engine.ensureContext()).not.toThrow();

    expect(mock.getCompressor()).toBeNull();
    expect(mock.connections).toContainEqual({ from: 'masterGain', to: 'splitter' });
    expect(mock.connections).toContainEqual({ from: 'masterGain', to: 'masterOutTap' });
    expect(mock.connections).toContainEqual({ from: 'masterOutTap', to: 'destination' });

    engine.reset();
  });

  it('4-track simultaneous playback (Drums + Bass + Synth + Pad) produces finite bounded levels and silences on stop', async () => {
    const mock = makeMockAudioContext(true);
    const engine = new BrowserAudioEngine(() => mock.ctx);
    engine.syncTracks([
      { id: 't-drum', pluginId: '@signalsandsorcery/drum-generator', role: 'kick', volume: 0.85, pan: 0 },
      { id: 't-bass', pluginId: '@signalsandsorcery/bass-generator', role: 'bass', volume: 0.85, pan: 0 },
      { id: 't-synth', pluginId: '@signalsandsorcery/synth-generator', role: 'lead', volume: 0.85, pan: 0 },
      { id: 't-pad', pluginId: '@signalsandsorcery/pad-generator', role: 'pad', volume: 0.85, pan: 0 },
    ]);
    engine.setChordProgression(['C:maj', 'A:min', 'F:maj', 'G:maj']);

    await engine.play();
    const lv = engine.getLevels();
    expect(Number.isFinite(lv.left)).toBe(true);
    expect(Number.isFinite(lv.right)).toBe(true);
    expect(Number.isFinite(lv.leftDb)).toBe(true);
    expect(lv.left).toBeGreaterThan(0);
    expect(lv.peakLeft).toBeLessThanOrEqual(1.05);
    expect(lv.peakRight).toBeLessThanOrEqual(1.05);

    engine.stop();
    const stopped = engine.getLevels();
    expect(stopped.active).toBe(false);
    expect(stopped.peakLeft).toBe(0);
    expect(stopped.peakRight).toBe(0);
    engine.reset();
  });

  it('clamps master volume/pan against NaN/Infinity/out-of-range and reset() cleans up and re-arms limiter', () => {
    const mock = makeMockAudioContext(true);
    const engine = new BrowserAudioEngine(() => mock.ctx);
    engine.ensureContext();

    // Volume clamping [0, 2] + NaN/Infinity guard
    expect(engine.setMasterVolume(1.25)).toEqual({ success: true, volume: 1.25 });
    expect(engine.setMasterVolume(Number.NaN)).toEqual({ success: true, volume: 1.25 });
    expect(engine.setMasterVolume(Number.POSITIVE_INFINITY)).toEqual({ success: true, volume: 1.25 });
    expect(engine.setMasterVolume(-5)).toEqual({ success: true, volume: 0 });
    expect(engine.setMasterVolume(9)).toEqual({ success: true, volume: 2 });

    // Pan clamping [-1, 1] + NaN/Infinity guard
    expect(engine.setMasterPan(-0.5)).toEqual({ success: true, pan: -0.5 });
    expect(engine.setMasterPan(Number.NaN)).toEqual({ success: true, pan: -0.5 });
    expect(engine.setMasterPan(Number.NEGATIVE_INFINITY)).toEqual({ success: true, pan: -0.5 });
    expect(engine.setMasterPan(-4)).toEqual({ success: true, pan: -1 });
    expect(engine.setMasterPan(4)).toEqual({ success: true, pan: 1 });

    // reset() closes context & clears active levels, then re-initializes limiter on next ensureContext()
    engine.reset();
    expect((mock.ctx as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    expect(engine.getLevels().active).toBe(false);

    engine.ensureContext();
    const limiter = mock.getCompressor();
    expect(limiter!.threshold.value).toBe(-3);
    expect(limiter!.knee.value).toBe(6);
    expect(limiter!.ratio.value).toBe(12);
    engine.reset();
  });
});
