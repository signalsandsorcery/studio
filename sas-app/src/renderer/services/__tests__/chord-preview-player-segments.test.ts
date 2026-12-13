/**
 * ChordPreviewPlayer — segments API (sub-bar chord preview).
 *
 * The player's legacy behavior (one chord per bar, whole notes) is pinned by
 * chord-preview-player.test.ts. This suite covers the additive segments API:
 *   - sliceSegmentsAtBarlines: barline splitting semantics
 *   - sub-bar segments attack at their exact beat
 *   - multi-bar holds re-attack at each barline (legacy-equivalent sound)
 *   - play({chords}) and play({segments}) schedule identically for
 *     bar-aligned input
 */

import {
  ChordPreviewPlayer,
  sliceSegmentsAtBarlines,
  type ChordPreviewEvent,
} from '../chord-preview-player';

interface FakeBufferSource {
  buffer: unknown;
  playbackRate: { value: number };
  connect: jest.Mock;
  disconnect: jest.Mock;
  start: jest.Mock;
  stop: jest.Mock;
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
}

function makeFakeContext(): FakeAudioContext {
  const createdSources: FakeBufferSource[] = [];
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
        connect: jest.fn().mockImplementation(function (this: FakeBufferSource, target: unknown) {
          return target;
        }),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
      };
      createdSources.push(src);
      return src;
    }),
    createGain: jest.fn().mockImplementation(() => ({
      gain: { value: 0, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn() },
      connect: jest.fn().mockImplementation(function (this: unknown, target: unknown) {
        return target;
      }),
      disconnect: jest.fn(),
    })),
    createdSources,
  };
  return ctx;
}

function makePlayer(context: FakeAudioContext): ChordPreviewPlayer {
  return new ChordPreviewPlayer({
    audioContextFactory: (): AudioContext => context as unknown as AudioContext,
    sampleUrl: '/stub/piano.mp3',
  });
}

/** Distinct scheduled attack times, sorted ascending. */
function attackTimes(context: FakeAudioContext): number[] {
  const times = context.createdSources.map(
    (src) => (src.start.mock.calls[0] as number[])[0],
  );
  return [...new Set(times)].sort((a, b) => a - b);
}

describe('sliceSegmentsAtBarlines', () => {
  it('passes whole-bar segments through unchanged', () => {
    expect(sliceSegmentsAtBarlines([{ symbol: 'A:min', startQn: 0, endQn: 4 }])).toEqual([
      { symbol: 'A:min', startQn: 0, endQn: 4, barIndex: 0 },
    ]);
  });

  it('splits a multi-bar hold at each barline (re-attack per bar)', () => {
    expect(sliceSegmentsAtBarlines([{ symbol: 'G:maj', startQn: 0, endQn: 8 }])).toEqual([
      { symbol: 'G:maj', startQn: 0, endQn: 4, barIndex: 0 },
      { symbol: 'G:maj', startQn: 4, endQn: 8, barIndex: 1 },
    ]);
  });

  it('keeps a sub-bar segment intact within its bar', () => {
    expect(sliceSegmentsAtBarlines([
      { symbol: 'C:maj', startQn: 0, endQn: 3 },
      { symbol: 'G:7', startQn: 3, endQn: 4 },
    ])).toEqual([
      { symbol: 'C:maj', startQn: 0, endQn: 3, barIndex: 0 },
      { symbol: 'G:7', startQn: 3, endQn: 4, barIndex: 0 },
    ]);
  });

  it('splits a segment that crosses a barline mid-way', () => {
    // F from beat 2 to beat 6 → beats 2-4 (bar 0) + beats 4-6 (bar 1)
    expect(sliceSegmentsAtBarlines([{ symbol: 'F:maj', startQn: 2, endQn: 6 }])).toEqual([
      { symbol: 'F:maj', startQn: 2, endQn: 4, barIndex: 0 },
      { symbol: 'F:maj', startQn: 4, endQn: 6, barIndex: 1 },
    ]);
  });

  it('skips empty symbols and zero-length segments', () => {
    expect(sliceSegmentsAtBarlines([
      { symbol: '', startQn: 0, endQn: 4 },
      { symbol: 'C:maj', startQn: 4, endQn: 4 },
    ])).toEqual([]);
  });
});

describe('ChordPreviewPlayer segments API', () => {
  let context: FakeAudioContext;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    context = makeFakeContext();
    originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async (): Promise<ArrayBuffer> => new ArrayBuffer(16),
    }) as unknown as typeof global.fetch;
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it('attacks a sub-bar chord at its exact beat', async () => {
    const player = makePlayer(context);
    // 120 BPM → 0.5 s/beat; start head-start is 0.05 s.
    await player.play({
      segments: [
        { symbol: 'C:maj', startQn: 0, endQn: 2 },
        { symbol: 'G:7', startQn: 2, endQn: 4 },
      ],
      bpm: 120,
    });
    expect(attackTimes(context)).toEqual([0.05, 0.05 + 2 * 0.5]);
  });

  it('re-attacks a multi-bar hold at each barline', async () => {
    const player = makePlayer(context);
    await player.play({
      segments: [{ symbol: 'G:maj', startQn: 0, endQn: 8 }],
      bpm: 120,
    });
    // Two attack groups: bar 0 at 0.05, bar 1 at 0.05 + 4 beats * 0.5 s.
    expect(attackTimes(context)).toEqual([0.05, 0.05 + 4 * 0.5]);
  });

  it('schedules identically for legacy chords[] and equivalent whole-bar segments', async () => {
    const legacyContext = makeFakeContext();
    const legacyPlayer = makePlayer(legacyContext);
    await legacyPlayer.play({ chords: ['A:min', 'F:maj'], bpm: 100 });

    const segContext = makeFakeContext();
    const segPlayer = makePlayer(segContext);
    await segPlayer.play({
      segments: [
        { symbol: 'A:min', startQn: 0, endQn: 4 },
        { symbol: 'F:maj', startQn: 4, endQn: 8 },
      ],
      bpm: 100,
    });

    expect(segContext.createdSources.length).toBe(legacyContext.createdSources.length);
    expect(attackTimes(segContext)).toEqual(attackTimes(legacyContext));
  });

  it('advance events carry startQn for beat-level UIs (barIndex preserved for the grid)', async () => {
    const player = makePlayer(context);
    const events: ChordPreviewEvent[] = [];
    player.addListener((e) => events.push(e));

    await player.play({
      segments: [
        { symbol: 'C:maj', startQn: 0, endQn: 3 },
        { symbol: 'G:7', startQn: 3, endQn: 4 },
      ],
      bpm: 120,
    });
    jest.advanceTimersByTime(10_000);

    const start = events.find((e) => e.type === 'start');
    expect(start).toMatchObject({ barIndex: 0, totalBars: 1, startQn: 0 });
    const advance = events.find((e) => e.type === 'advance');
    expect(advance).toMatchObject({ barIndex: 0, startQn: 3 });
  });

  it('empty segments is a no-op (no sources, no events)', async () => {
    const player = makePlayer(context);
    const events: ChordPreviewEvent[] = [];
    player.addListener((e) => events.push(e));
    await player.play({ segments: [], bpm: 120 });
    expect(context.createdSources.length).toBe(0);
    expect(events).toEqual([]);
    expect(player.isPlaying()).toBe(false);
  });
});
