/**
 * ChordPreviewPlayer — meter-aware scheduling (Migration 078, P7).
 *
 * Legacy 4/4 behavior stays pinned by chord-preview-player.test.ts and
 * chord-preview-player-segments.test.ts (both unchanged). This suite covers
 * the `timeSignature` play option:
 *  - slot duration = qnPerSlot × (60/bpm) — 6/8 at 120 BPM → 0.25 s/slot
 *  - barlines fall every slotsPerBar slots (6/8 → 6, 3/4 → 3)
 *  - explicit '4/4' schedules byte-identically to omitting the option
 *  - unparseable meters fall back to 4/4
 */

import {
  ChordPreviewPlayer,
  sliceSegmentsAtBarlines,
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

describe('sliceSegmentsAtBarlines — slotsPerBar parameter', () => {
  it('splits at 6-slot barlines for 6/8 (slotsPerBar=6)', () => {
    expect(sliceSegmentsAtBarlines([{ symbol: 'G:maj', startQn: 0, endQn: 12 }], 6)).toEqual([
      { symbol: 'G:maj', startQn: 0, endQn: 6, barIndex: 0 },
      { symbol: 'G:maj', startQn: 6, endQn: 12, barIndex: 1 },
    ]);
  });

  it('keeps a sub-bar 3/4 segment intact and indexes bars by 3 slots', () => {
    expect(sliceSegmentsAtBarlines([
      { symbol: 'C:maj', startQn: 0, endQn: 2 },
      { symbol: 'G:7', startQn: 2, endQn: 3 },
      { symbol: 'F:maj', startQn: 3, endQn: 6 },
    ], 3)).toEqual([
      { symbol: 'C:maj', startQn: 0, endQn: 2, barIndex: 0 },
      { symbol: 'G:7', startQn: 2, endQn: 3, barIndex: 0 },
      { symbol: 'F:maj', startQn: 3, endQn: 6, barIndex: 1 },
    ]);
  });

  it('defaults to the legacy 4-slot barline grid when omitted', () => {
    expect(sliceSegmentsAtBarlines([{ symbol: 'A:min', startQn: 0, endQn: 8 }])).toEqual([
      { symbol: 'A:min', startQn: 0, endQn: 4, barIndex: 0 },
      { symbol: 'A:min', startQn: 4, endQn: 8, barIndex: 1 },
    ]);
  });
});

describe('ChordPreviewPlayer — meter-aware scheduling', () => {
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

  it('6/8 at 120 BPM: a slot lasts 0.25 s (0.5 qn × 0.5 s/qn)', async () => {
    const player = makePlayer(context);
    // Two half-bar segments in one 6/8 bar: attacks at slot 0 and slot 3.
    await player.play({
      segments: [
        { symbol: 'C:maj', startQn: 0, endQn: 3 },
        { symbol: 'G:7', startQn: 3, endQn: 6 },
      ],
      bpm: 120,
      timeSignature: '6/8',
    });
    // Head start 0.05 s; slot 3 → 0.05 + 3 × 0.25 = 0.8 s.
    expect(attackTimes(context)).toEqual([0.05, 0.05 + 3 * 0.25]);
  });

  it('6/8 re-attacks a multi-bar hold at the 6-slot barline, not the legacy 4', async () => {
    const player = makePlayer(context);
    await player.play({
      segments: [{ symbol: 'G:maj', startQn: 0, endQn: 12 }],
      bpm: 120,
      timeSignature: '6/8',
    });
    // Bar 1 starts at slot 6 → 0.05 + 6 × 0.25 = 1.55 s. A 4-slot barline
    // would have produced attacks at 1.05/2.05 instead.
    expect(attackTimes(context)).toEqual([0.05, 0.05 + 6 * 0.25]);
  });

  it('3/4 at 120 BPM keeps quarter-note slots (0.5 s) with 3-slot bars', async () => {
    const player = makePlayer(context);
    await player.play({
      // Legacy chords[] shape: one chord PER BAR — 3/4 bars are 3 slots.
      chords: ['A:min', 'F:maj'],
      bpm: 120,
      timeSignature: '3/4',
    });
    expect(attackTimes(context)).toEqual([0.05, 0.05 + 3 * 0.5]);
  });

  it("an explicit '4/4' schedules identically to omitting the option", async () => {
    const implicitContext = makeFakeContext();
    await makePlayer(implicitContext).play({
      segments: [{ symbol: 'A:min', startQn: 0, endQn: 8 }],
      bpm: 100,
    });

    const explicitContext = makeFakeContext();
    await makePlayer(explicitContext).play({
      segments: [{ symbol: 'A:min', startQn: 0, endQn: 8 }],
      bpm: 100,
      timeSignature: '4/4',
    });

    expect(attackTimes(explicitContext)).toEqual(attackTimes(implicitContext));
    expect(explicitContext.createdSources.length).toBe(implicitContext.createdSources.length);
  });

  it('falls back to 4/4 for an unparseable meter', async () => {
    const player = makePlayer(context);
    await player.play({
      segments: [{ symbol: 'A:min', startQn: 0, endQn: 8 }],
      bpm: 120,
      timeSignature: 'waltz',
    });
    // 4/4 fallback: barline at slot 4, slots at 0.5 s.
    expect(attackTimes(context)).toEqual([0.05, 0.05 + 4 * 0.5]);
  });
});
