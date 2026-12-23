import { BrowserAudioEngine } from '../browserAudioEngine';

function makeMockAudioContext(withCompressor: boolean) {
  const connections: Array<{ from: string; to: string }> = [];
  let gainCount = 0;
  const signal = { level: 0.72 };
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
          cancelScheduledValues: jest.fn(),
          linearRampToValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
      };
    }),
    createStereoPanner: jest.fn(() => ({
      ...makeNode('masterPan'),
      pan: { value: 0, setValueAtTime: jest.fn(), cancelScheduledValues: jest.fn(), linearRampToValueAtTime: jest.fn() },
    })),
    createChannelSplitter: jest.fn(() => makeNode('splitter')),
    createAnalyser: jest.fn(() => ({
      ...makeNode('analyser'),
      fftSize: 256,
      getFloatTimeDomainData: jest.fn((buf: Float32Array) => {
        for (let i = 0; i < buf.length; i += 1) {
          buf[i] = signal.level * Math.sin(i * 0.25);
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
    signal,
    getCompressor: () => compressorNode,
  };
}

// The master bus has no limiter (#682): Core has none, and the one Web had added 0.68 dB at every level without
// stopping clipping. These cases keep what the old limiter suite also guarded: the wiring from the master gain to the
// meter and the output, bounded meter readings, and master controls that ignore values that are not numbers.
describe('BrowserAudioEngine master bus: wiring and control guards', () => {
  it.each([
    ['offers a compressor', true],
    ['has no compressor', false],
  ])('wires the master gain straight to the meter and the output when the browser %s', (_name, withCompressor) => {
    const mock = makeMockAudioContext(withCompressor);
    const engine = new BrowserAudioEngine(() => mock.ctx);
    expect(engine.ensureContext()).toBe(mock.ctx);

    expect(mock.getCompressor()).toBeNull();
    expect(mock.connections).toContainEqual({ from: 'masterGain', to: 'splitter' });
    expect(mock.connections).toContainEqual({ from: 'masterGain', to: 'masterOutTap' });
    expect(mock.connections).toContainEqual({ from: 'masterOutTap', to: 'destination' });
    expect(mock.connections.filter((c) => c.from === 'masterLimiter' || c.to === 'masterLimiter')).toEqual([]);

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

    // The meter shows what is at the output, not whether the deck plays: a voice that Stop missed is seen.
    engine.stop();
    expect(engine.getLevels().peakLeft).toBeGreaterThan(0);
    engine.stop();
    mock.signal.level = 0;
    const stopped = engine.getLevels();
    expect(stopped.active).toBe(false);
    expect(stopped.peakLeft).toBe(0);
    expect(stopped.peakRight).toBe(0);
    engine.reset();
  });

  it('clamps master volume/pan against NaN/Infinity/out-of-range, and reset() closes the context and the next one is wired the same', () => {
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

    // reset() closes the context and clears the levels; the next context gets the same chain, still without a limiter.
    engine.reset();
    expect((mock.ctx as unknown as { close: jest.Mock }).close).toHaveBeenCalledTimes(1);
    expect(engine.getLevels().active).toBe(false);

    expect(mock.connections.filter((c) => c.to === 'destination')).toHaveLength(1);
    engine.ensureContext();
    expect(mock.getCompressor()).toBeNull();
    expect(mock.connections.filter((c) => c.to === 'destination')).toHaveLength(2);
    engine.reset();
  });
});
