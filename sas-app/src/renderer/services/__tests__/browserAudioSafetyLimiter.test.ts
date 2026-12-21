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
        gain: { value: 1, setValueAtTime: jest.fn() },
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
      getFloatTimeDomainData: jest.fn(),
    })),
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
});
