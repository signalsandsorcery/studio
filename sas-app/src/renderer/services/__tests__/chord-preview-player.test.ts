import { ChordPreviewPlayer } from '../chord-preview-player';

// Minimal AudioContext stub — just enough to satisfy ChordPreviewPlayer.
// jsdom does not ship an AudioContext implementation, so we build one by hand.

interface FakeBufferSource {
  buffer: unknown;
  playbackRate: { value: number };
  connect: jest.Mock;
  disconnect: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
}

interface FakeGainNode {
  gain: {
    value: number;
    setValueAtTime: jest.Mock;
    linearRampToValueAtTime: jest.Mock;
  };
  connect: jest.Mock;
  disconnect: jest.Mock;
}

interface FakeAudioContext {
  state: 'running' | 'suspended';
  currentTime: number;
  destination: Record<string, unknown>;
  resume: jest.Mock;
  close: jest.Mock;
  decodeAudioData: jest.Mock;
  createBufferSource: jest.Mock;
  createGain: jest.Mock;
  createdSources: FakeBufferSource[];
  createdGains: FakeGainNode[];
}

function makeFakeContext(): FakeAudioContext {
  const createdSources: FakeBufferSource[] = [];
  const createdGains: FakeGainNode[] = [];

  const ctx: FakeAudioContext = {
    state: 'running',
    currentTime: 0,
    destination: {},
    resume: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    decodeAudioData: jest.fn().mockImplementation(async () => ({ duration: 2, numberOfChannels: 1, sampleRate: 44100 })),
    createBufferSource: jest.fn().mockImplementation((): FakeBufferSource => {
      const src: FakeBufferSource = {
        buffer: null,
        playbackRate: { value: 1 },
        connect: jest.fn().mockImplementation(function(this: FakeBufferSource, target: unknown) {
          return target;
        }),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
      };
      createdSources.push(src);
      return src;
    }),
    createGain: jest.fn().mockImplementation((): FakeGainNode => {
      const gain: FakeGainNode = {
        gain: {
          value: 0,
          setValueAtTime: jest.fn(),
          linearRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn().mockImplementation(function(this: FakeGainNode, target: unknown) {
          return target;
        }),
        disconnect: jest.fn(),
      };
      createdGains.push(gain);
      return gain;
    }),
    createdSources,
    createdGains,
  };

  return ctx;
}

function makeFetchStub(ok: boolean): jest.Mock {
  return jest.fn().mockResolvedValue({
    ok,
    arrayBuffer: async (): Promise<ArrayBuffer> => new ArrayBuffer(16),
  });
}

describe('ChordPreviewPlayer', () => {
  let context: FakeAudioContext;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    context = makeFakeContext();
    originalFetch = global.fetch;
    global.fetch = makeFetchStub(true) as unknown as typeof global.fetch;
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it('schedules one buffer source per chord tone across all bars', async () => {
    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/stub/piano.mp3',
    });

    // Cmaj7 + Am + F + G → 4+3+3+3 = 13 pitches
    await player.play({ chords: ['C:maj7', 'A:min', 'F:maj', 'G:maj'], bpm: 120 });

    expect(context.createdSources.length).toBe(13);
    expect(context.createBufferSource).toHaveBeenCalledTimes(13);
    // Every source started and scheduled to stop
    for (const src of context.createdSources) {
      expect(src.start).toHaveBeenCalledTimes(1);
      expect(src.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('decodes the sample only once across multiple plays', async () => {
    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/stub/piano.mp3',
    });

    await player.play({ chords: ['C:maj'], bpm: 120 });
    await player.play({ chords: ['D:maj'], bpm: 120 });
    await player.play({ chords: ['E:maj'], bpm: 120 });

    expect(context.decodeAudioData).toHaveBeenCalledTimes(1);
  });

  it('emits start → advance → stop events across a multi-bar progression', async () => {
    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/stub/piano.mp3',
    });

    const events: Array<{ type: string; barIndex?: number }> = [];
    player.addListener((e): void => {
      events.push(e.type === 'stop' || e.type === 'error' ? { type: e.type } : { type: e.type, barIndex: e.barIndex });
    });

    await player.play({ chords: ['C:maj', 'D:maj', 'E:maj', 'F:maj'], bpm: 240 });

    // Drain all scheduled advance/stop timers.
    jest.runAllTimers();

    expect(events[0]).toEqual({ type: 'start', barIndex: 0 });
    expect(events.filter((e) => e.type === 'advance').map((e) => e.barIndex)).toEqual([1, 2, 3]);
    expect(events[events.length - 1]).toEqual({ type: 'stop' });
  });

  it('stop() cancels all scheduled sources', async () => {
    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/stub/piano.mp3',
    });

    await player.play({ chords: ['C:maj7', 'A:min'], bpm: 120 });
    player.stop();

    // Every source is explicitly stopped + disconnected.
    for (const src of context.createdSources) {
      // start/stop called twice (scheduled stop + manual stop) OR once if already ended.
      expect(src.stop).toHaveBeenCalled();
      expect(src.disconnect).toHaveBeenCalled();
    }
    expect(player.isPlaying()).toBe(false);
  });

  it('emits an error event when the sample fetch fails', async () => {
    global.fetch = makeFetchStub(false) as unknown as typeof global.fetch;

    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/missing.mp3',
    });
    const events: string[] = [];
    player.addListener((e): void => {
      events.push(e.type);
    });

    await player.play({ chords: ['C:maj'], bpm: 120 });

    expect(events).toContain('error');
    expect(context.createBufferSource).not.toHaveBeenCalled();
  });

  it('stopping when not playing does not emit a spurious stop event', () => {
    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/stub/piano.mp3',
    });
    const events: string[] = [];
    player.addListener((e): void => {
      events.push(e.type);
    });

    player.stop();
    expect(events).toEqual([]);
  });

  it('dispose() closes the AudioContext', async () => {
    const player = new ChordPreviewPlayer({
      audioContextFactory: (): AudioContext => context as unknown as AudioContext,
      sampleUrl: '/stub/piano.mp3',
    });
    await player.play({ chords: ['C:maj'], bpm: 120 });
    player.dispose();
    expect(context.close).toHaveBeenCalledTimes(1);
  });
});
