/**
 * useRecorder state-machine tests (Phase 8.1 — batch model)
 *
 * Drives the hook through every state transition with a mocked
 * PluginHost: idle → arming → recording (×N loops) → stopping → idle,
 * plus the error and cancel paths.
 *
 * Key Phase 8.1 invariants verified:
 *   1. The engine boundary RPC (`markRecordingChunkBoundary`) is called
 *      on every loop boundary, the first one too: the pass that Record
 *      opened ends there, and each pass is a take of its own.
 *   2. `onSessionFinalized` fires EXACTLY ONCE per stop, with the full
 *      ordered chunk list. No per-chunk callback fires during recording.
 *   3. `cancel` does NOT fire `onSessionFinalized` — buffered chunks
 *      are dropped on cancel.
 */

import { renderHook, act, waitFor } from '@testing-library/react';
import type {
  PluginHost,
  RecordingChunkFinalizedEvent,
  DeckBoundaryEvent,
} from '@signalsandsorcery/plugin-sdk';
import { useRecorder } from '../useRecorder';

interface MockHostState {
  startCallCount: number;
  startResolves: boolean;
  startError: string | null;
  stopCallCount: number;
  markBoundaryCallCount: number;
  /** Host-time values forwarded to markRecordingChunkBoundary, in order. */
  markBoundaryHostTimes: Array<number | undefined>;
  boundaryListeners: Array<(event: DeckBoundaryEvent) => void>;
  chunkListeners: Array<(event: RecordingChunkFinalizedEvent) => void>;
  endedListeners: Array<(event: { reason: string; empty: boolean }) => void>;
}

function createMockHost(): { host: PluginHost; state: MockHostState } {
  const state: MockHostState = {
    startCallCount: 0,
    startResolves: true,
    startError: null,
    stopCallCount: 0,
    markBoundaryCallCount: 0,
    markBoundaryHostTimes: [],
    boundaryListeners: [],
    chunkListeners: [],
    endedListeners: [],
  };

  const host = {
    startTrackRecording: jest.fn(async (_deviceId: string) => {
      state.startCallCount++;
      if (!state.startResolves) {
        throw new Error(state.startError ?? 'mock start error');
      }
    }),
    stopTrackRecording: jest.fn(async () => {
      state.stopCallCount++;
      return { finalChunkPath: '/tmp/take-final.wav', durationMs: 1000 };
    }),
    markRecordingChunkBoundary: jest.fn(async (boundaryHostTimeNs?: number) => {
      state.markBoundaryCallCount++;
      state.markBoundaryHostTimes.push(boundaryHostTimeNs);
    }),
    onDeckBoundary: jest.fn((listener: (event: DeckBoundaryEvent) => void) => {
      state.boundaryListeners.push(listener);
      return () => {
        state.boundaryListeners = state.boundaryListeners.filter((l) => l !== listener);
      };
    }),
    onRecordingChunkFinalized: jest.fn(
      (listener: (event: RecordingChunkFinalizedEvent) => void) => {
        state.chunkListeners.push(listener);
        return () => {
          state.chunkListeners = state.chunkListeners.filter((l) => l !== listener);
        };
      }
    ),
    onRecordingEnded: jest.fn((listener: (event: { reason: string; empty: boolean }) => void) => {
      state.endedListeners.push(listener);
      return () => {
        state.endedListeners = state.endedListeners.filter((l) => l !== listener);
      };
    }),
  } as unknown as PluginHost;

  return { host, state };
}

function fireBoundary(
  state: MockHostState,
  loopCount: number,
  boundaryHostTimeNs?: number,
): void {
  const event: DeckBoundaryEvent = {
    deckId: 'loop-a',
    bar: 0,
    beat: 0,
    loopCount,
    boundaryHostTimeNs,
  };
  for (const listener of state.boundaryListeners) {
    listener(event);
  }
}

function fireChunkFinalized(state: MockHostState, chunkIndex: number): void {
  const event: RecordingChunkFinalizedEvent = {
    filePath: `/tmp/take-${chunkIndex}.wav`,
    chunkIndex,
    durationMs: 100,
    sampleRate: 48000,
    channels: 1,
  };
  for (const listener of state.chunkListeners) {
    listener(event);
  }
}

describe('useRecorder (Phase 8.1 batch model)', () => {
  it('starts in the idle state with no error and zero chunks', () => {
    const { host } = createMockHost();
    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    expect(result.current.state).toBe('idle');
    expect(result.current.error).toBeNull();
    expect(result.current.chunksFinalized).toBe(0);
  });

  it.each([
    { empty: false, made: [1] },
    { empty: true, made: [] },
  ])('a recording the engine ended is over, and its takes are kept ($made)', async ({ empty, made }) => {
    const { host, state } = createMockHost();
    const onSessionFinalized = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized }));
    await act(() => result.current.start('mic'));
    act(() => fireBoundary(state, 1));
    expect(result.current.state).toBe('recording');
    act(() => {
      for (const n of made) fireChunkFinalized(state, n);
      for (const l of state.endedListeners) l({ reason: 'deviceLost', empty });
    });
    await waitFor(() => expect(result.current.state).toBe('idle'));
    expect(result.current.error).toBeNull();
    expect(onSessionFinalized).toHaveBeenCalledTimes(1);
    expect(onSessionFinalized.mock.calls[0][0].map((c: RecordingChunkFinalizedEvent) => c.chunkIndex)).toEqual(made);
    // Idle: a late word changes nothing.
    act(() => state.endedListeners.forEach((l) => l({ reason: 'deviceLost', empty })));
    expect(state.stopCallCount).toBe(1);
  });

  it.each([['before the page is drawn again', false], ['before the start is confirmed', true]])('a recording that ends %s is over', async (_when, unconfirmed) => {
    const { host, state } = createMockHost();
    const onSessionFinalized = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized }));
    let confirm = (): void => {};
    if (unconfirmed) (host.startTrackRecording as jest.Mock).mockImplementation(() => new Promise<void>(resolve => { confirm = resolve; }));
    await act(async () => {
      const started = result.current.start('mic-1');
      for (const listener of state.endedListeners) listener({ reason: 'deviceLost', empty: true });
      await new Promise(resolve => setTimeout(resolve, 100));
      confirm();
      await started;
    });
    act(() => fireBoundary(state, 0));
    expect([result.current.state, state.stopCallCount, state.boundaryListeners.length]).toEqual(['idle', 1, 0]);

    // And the next one starts.
    if (unconfirmed) (host.startTrackRecording as jest.Mock).mockResolvedValue(undefined);
    await act(async () => { await result.current.start('mic-1'); });
    expect(result.current.state).toBe('arming');
  });

  it('a host that cannot tell is a host as before', () => {
    const { host } = createMockHost();
    delete (host as { onRecordingEnded?: unknown }).onRecordingEnded;
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: jest.fn() }));
    expect(result.current.state).toBe('idle');
  });

  it('transitions idle → arming → recording when start succeeds and a deck boundary fires', async () => {
    const { host, state } = createMockHost();
    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    await act(async () => {
      await result.current.start('mic-1');
    });

    expect(state.startCallCount).toBe(1);
    expect(result.current.state).toBe('arming');

    act(() => {
      fireBoundary(state, 0);
    });
    expect(result.current.state).toBe('recording');
    // The first wrap ends the pass that Record opened.
    expect(state.markBoundaryCallCount).toBe(1);
  });

  it('marks a boundary on each subsequent boundary while recording', async () => {
    const { host, state } = createMockHost();
    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0);
    });

    act(() => {
      fireBoundary(state, 1);
    });
    act(() => {
      fireBoundary(state, 2);
    });
    act(() => {
      fireBoundary(state, 3);
    });

    expect(state.markBoundaryCallCount).toBe(4);
  });

  it('buffers chunks during recording — onSessionFinalized does NOT fire per chunk', async () => {
    const { host, state } = createMockHost();
    const onSession = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: onSession }));

    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0);
    });

    // Three chunks finalize while recording — none of these should
    // trigger onSessionFinalized.
    act(() => {
      fireChunkFinalized(state, 0);
    });
    act(() => {
      fireChunkFinalized(state, 1);
    });
    act(() => {
      fireChunkFinalized(state, 2);
    });

    expect(onSession).not.toHaveBeenCalled();
    // chunksFinalized counter still updates so the panel can show progress.
    expect(result.current.chunksFinalized).toBe(3);
  });

  it('flushes the entire chunk buffer to onSessionFinalized exactly once on stop', async () => {
    const { host, state } = createMockHost();
    const onSession = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: onSession }));

    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0);
    });

    act(() => {
      fireChunkFinalized(state, 0);
    });
    act(() => {
      fireChunkFinalized(state, 1);
    });
    act(() => {
      fireChunkFinalized(state, 2);
    });

    // Stop. The hook waits ~50ms for the final chunk to land via the
    // engine event channel; simulate that arriving during the wait.
    await act(async () => {
      const stopPromise = result.current.stop();
      // Final chunk fires while stop() is awaiting the dispatch window.
      fireChunkFinalized(state, 3);
      await stopPromise;
    });

    expect(onSession).toHaveBeenCalledTimes(1);
    const flushedChunks = onSession.mock.calls[0][0] as RecordingChunkFinalizedEvent[];
    expect(flushedChunks).toHaveLength(4);
    expect(flushedChunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2, 3]);

    await waitFor(() => {
      expect(result.current.state).toBe('idle');
    });
  });

  it('keeps the takes when the deck, stopped by the same press, asks to stop again before React has rendered', async () => {
    const { host, state } = createMockHost();
    const onSession = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: onSession }));
    await act(async () => { await result.current.start('mic-1'); });
    // A host refuses to stop a recording that is over.
    (host.stopTrackRecording as jest.Mock).mockImplementation(async () => {
      state.stopCallCount++;
      if (state.stopCallCount > 1) throw new Error('No recording is running.');
      await Promise.resolve();
      fireChunkFinalized(state, 0);
      return { finalChunkPath: '/tmp/take-0.wav', durationMs: 100 };
    });
    await act(async () => { await Promise.all([result.current.stop(), result.current.stop()]); });
    expect(state.stopCallCount).toBe(1);
    expect(onSession).toHaveBeenCalledTimes(1);
    expect(onSession.mock.calls[0][0]).toHaveLength(1);
    expect(result.current).toMatchObject({ state: 'idle', error: null });
  });

  it('transitions to error state when startTrackRecording rejects', async () => {
    const { host, state } = createMockHost();
    state.startResolves = false;
    state.startError = 'Permission denied';

    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    await act(async () => {
      await result.current.start('mic-1');
    });

    expect(result.current.state).toBe('error');
    expect(result.current.error).toBe('Permission denied');
  });

  it('cancel drops buffered chunks and does NOT fire onSessionFinalized', async () => {
    const { host, state } = createMockHost();
    const onSession = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: onSession }));

    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0);
    });
    act(() => {
      fireChunkFinalized(state, 0);
    });
    act(() => {
      fireChunkFinalized(state, 1);
    });

    await act(async () => {
      await result.current.cancel();
    });

    expect(onSession).not.toHaveBeenCalled();
    expect(result.current.state).toBe('idle');
    expect(result.current.error).toBeNull();
    expect(result.current.chunksFinalized).toBe(0);
  });

  it('start during arming/recording is a no-op (does not call startTrackRecording twice)', async () => {
    const { host, state } = createMockHost();
    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    await act(async () => {
      await result.current.start('mic-1');
    });
    expect(state.startCallCount).toBe(1);

    // Second start while still in arming state — should be ignored.
    await act(async () => {
      await result.current.start('mic-1');
    });
    expect(state.startCallCount).toBe(1);
  });

  it('chunk events arriving after a session ends are ignored (no leak into next session)', async () => {
    const { host, state } = createMockHost();
    const onSession = jest.fn();
    const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: onSession }));

    // Session 1: start, capture, stop.
    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0);
    });
    act(() => {
      fireChunkFinalized(state, 0);
    });
    await act(async () => {
      await result.current.stop();
    });

    // Late chunk event (shouldn't happen in practice, but defensive).
    onSession.mockClear();
    act(() => {
      fireChunkFinalized(state, 99);
    });

    // Late event should NOT trigger another callback or affect the next session.
    expect(onSession).not.toHaveBeenCalled();

    // Session 2: start fresh — chunksFinalized starts at 0.
    await act(async () => {
      await result.current.start('mic-1');
    });
    expect(result.current.chunksFinalized).toBe(0);
  });

  // ────────────────────────────────────────────────────────────────────
  // Path 2 / sample-perfect-recording: boundaryHostTimeNs plumbing.
  //
  // The hook must forward the audio-thread-captured host-time from
  // the DeckBoundaryEvent into markRecordingChunkBoundary verbatim,
  // so the engine can split chunks at the EXACT recorder-sample
  // (not "wherever the writer is"). Round-tripping through seconds
  // or coercing to undefined would defeat the whole pipeline.
  // ────────────────────────────────────────────────────────────────────

  it('forwards boundaryHostTimeNs verbatim into markRecordingChunkBoundary', async () => {
    const { host, state } = createMockHost();
    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0, 1_000_000_000);
    });
    expect(state.markBoundaryCallCount).toBe(1);

    // Subsequent boundaries each carry a distinct host-time. The
    // recorder must call markRecordingChunkBoundary with that exact
    // value as its first argument.
    act(() => {
      fireBoundary(state, 1, 2_000_000_000);
    });
    act(() => {
      fireBoundary(state, 2, 3_500_000_001);
    });
    act(() => {
      fireBoundary(state, 3, 5_750_123_456);
    });

    expect(state.markBoundaryCallCount).toBe(4);
    expect(state.markBoundaryHostTimes).toEqual([
      1_000_000_000,
      2_000_000_000,
      3_500_000_001,
      5_750_123_456,
    ]);
  });

  it('forwards undefined when boundaryHostTimeNs is absent (legacy path)', async () => {
    const { host, state } = createMockHost();
    const { result } = renderHook(() =>
      useRecorder(host, { onSessionFinalized: jest.fn() })
    );

    await act(async () => {
      await result.current.start('mic-1');
    });
    act(() => {
      fireBoundary(state, 0);  // no host-time
    });
    act(() => {
      fireBoundary(state, 1);  // no host-time
    });
    act(() => {
      fireBoundary(state, 2);  // no host-time
    });

    expect(state.markBoundaryCallCount).toBe(3);
    expect(state.markBoundaryHostTimes).toEqual([undefined, undefined, undefined]);
  });

  describe('a wrap between the question for a start and its answer', () => {
    /** A start that is answered by hand. */
    const slowStart = () => {
      const { host, state } = createMockHost();
      let answer: (refusal?: string) => void = () => undefined;
      (host as { startTrackRecording: unknown }).startTrackRecording = () => new Promise<void>((resolve, reject) => {
        answer = (refusal) => (refusal ? reject(new Error(refusal)) : resolve());
      });
      const { result } = renderHook(() => useRecorder(host, { onSessionFinalized: jest.fn() }));
      act(() => { void result.current.start('mic-1'); });
      return { state, result, answer: (refusal?: string) => act(async () => { answer(refusal); await new Promise((resolve) => setTimeout(resolve, 40)); }) };
    };

    it('cuts at its own time once the start is answered, each apart from the next; one without a time does not', async () => {
      const { state, answer } = slowStart();
      const at: number[] = [];
      const plain = state.markBoundaryHostTimes.push.bind(state.markBoundaryHostTimes);
      state.markBoundaryHostTimes.push = (...times) => { at.push(performance.now()); return plain(...times); };
      act(() => { fireBoundary(state, 0, 1_000); fireBoundary(state, 1); fireBoundary(state, 2, 2_000); });
      expect(Array.from(state.markBoundaryHostTimes)).toEqual([]);
      await answer();
      expect(Array.from(state.markBoundaryHostTimes)).toEqual([1_000, 2_000]);
      expect(at[1] - at[0]).toBeGreaterThan(5);
      act(() => fireBoundary(state, 3, 3_000));
      expect(Array.from(state.markBoundaryHostTimes)).toEqual([1_000, 2_000, 3_000]);
    });

    it('cuts nothing when the start is refused, and nobody listens any more', async () => {
      const { state, result, answer } = slowStart();
      act(() => fireBoundary(state, 0, 1_000));
      await answer('no input');
      expect([result.current.state, state.markBoundaryHostTimes, state.boundaryListeners]).toEqual(['error', [], []]);
    });

    it('cuts nothing when Stop came first', async () => {
      const { state, result, answer } = slowStart();
      act(() => fireBoundary(state, 0, 1_000));
      await act(async () => { await result.current.stop(); });
      await answer();
      expect([result.current.state, state.markBoundaryHostTimes, state.boundaryListeners]).toEqual(['idle', [], []]);
    });
  });
});
