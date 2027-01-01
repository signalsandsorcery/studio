/**
 * useRecorder — loop-aware recording state machine for the recorder plugin.
 *
 * State transitions:
 *
 *   idle ──Record──► arming (the first pass, from where the input opened)
 *                       │
 *                       ├──onDeckBoundary──► markRecordingChunkBoundary, at every wrap
 *                       │                     ↓ engine emits chunkFinalized
 *                       │                     hook BUFFERS the chunk
 *                       │                     ↓
 *                       │                  recording (loop N+1)
 *                       │
 *                       └──Stop──► stopping ──stopTrackRecording──►
 *                                  final chunk added to buffer
 *                                  → onSessionFinalized(chunks[]) fires once
 *                                  → idle
 *
 * Key design (Phase 8.1): the hook does NOT touch tracks per-chunk during
 * recording. It buffers `RecordingChunkFinalizedEvent` payloads in memory
 * and emits a single `onSessionFinalized(chunks)` callback on stop. The
 * caller (RecorderPanel) processes the full list in a tight batch — this
 * keeps the audio thread free from audio track-creation pressure
 * during the live capture window.
 *
 * The 1:1 mapping (one chunk → one audio track) is preserved; only
 * the *timing* of track creation moves to stop.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  PluginHost,
  RecordingChunkFinalizedEvent,
} from '@signalsandsorcery/plugin-sdk';

/** The engine takes a mark that follows another one at once for a mistake, and drops it. */
const MARK_GAP_MS = 10;
const FINAL_CHUNK_WAIT_MS = 50;

export type RecorderState = 'idle' | 'arming' | 'recording' | 'stopping' | 'error';

export interface UseRecorderResult {
  state: RecorderState;
  /** Last error message, when state==='error'. Cleared when leaving error. */
  error: string | null;
  /** Number of chunks captured so far in the current session. */
  chunksFinalized: number;
  /**
   * Begin a session. Arms first; engine waits for the next deck boundary. Answers whether it runs: not when it was
   * refused, or stopped meanwhile.
   *
   * Note: `deviceId` becomes optional once the SDK widens
   * `host.startTrackRecording` to accept undefined (Phase 8.4); until
   * then the caller must supply the platform-resolved input device id.
   */
  start: (deviceId: string) => Promise<boolean>;
  /** End the current session. All chunks are delivered via onSessionFinalized. */
  stop: () => Promise<void>;
  /**
   * Cancel the current arming/recording state without finalizing the
   * pending session. No `onSessionFinalized` fires; buffered chunks are
   * dropped. Used when scenes change mid-session.
   */
  cancel: () => Promise<void>;
}

export interface UseRecorderOptions {
  /**
   * Called once when a session ends cleanly via `stop()` with the full
   * ordered list of finalized chunks (boundary chunks + the final chunk
   * from the stop call). The caller is responsible for batch-creating
   * audio tracks from these chunks.
   */
  onSessionFinalized: (chunks: RecordingChunkFinalizedEvent[]) => void | Promise<void>;
}

/**
 * Drives the recorder state machine against a PluginHost. Subscribes to
 * `host.onDeckBoundary` while recording so each loop boundary issues
 * `host.markRecordingChunkBoundary`. Buffers `chunkFinalized` events in
 * memory; flushes them via `onSessionFinalized` on stop.
 */
export function useRecorder(
  host: PluginHost,
  { onSessionFinalized }: UseRecorderOptions
): UseRecorderResult {
  const [state, setState] = useState<RecorderState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [chunksFinalized, setChunksFinalized] = useState(0);

  // Refs needed to bridge between the engine event callback (which lives
  // outside React's render cycle) and current React state.
  const stateRef = useRef<RecorderState>('idle');
  stateRef.current = state;

  const onSessionFinalizedRef = useRef(onSessionFinalized);
  onSessionFinalizedRef.current = onSessionFinalized;

  // Buffered chunks for the active session. Reset on start; flushed on
  // stop. Held in a ref so the engine event callback can append to it
  // without triggering re-renders for every chunk.
  const chunksBufferRef = useRef<RecordingChunkFinalizedEvent[]>([]);

  const stopRef = useRef<() => Promise<void>>(async () => undefined);
  const stoppingRef = useRef<Promise<void> | null>(null);

  // Keep boundary listener subscribed only while we're actively recording.
  const boundaryUnsubRef = useRef<(() => void) | null>(null);
  // The times of the wraps heard while the start is not answered yet; null once it is.
  const earlyWrapsRef = useRef<number[] | null>(null);

  // Chunk-finalized listener subscribed for the lifetime of the hook.
  // Plugin host auto-cleans these on plugin deactivation.
  useEffect(() => {
    const unsub = host.onRecordingChunkFinalized((event) => {
      // Accept events only while a session is active. A late event from
      // a previous session (e.g. cancel-then-quick-restart) gets dropped.
      const s = stateRef.current;
      if (s === 'idle' || s === 'error') return;
      chunksBufferRef.current.push(event);
      setChunksFinalized(chunksBufferRef.current.length);
    });
    return () => {
      // The panel closed during a recording: it ends as with Stop, and its last chunk is still heard.
      void stopRef.current().finally(unsub);
    };
  }, [host]);

  const mark = useCallback((time: number | undefined): void => {
    host
      .markRecordingChunkBoundary(time)
      .catch((err) => {
        console.error('[useRecorder] markRecordingChunkBoundary failed:', err);
      });
  }, [host]);

  const subscribeBoundaryListener = useCallback(() => {
    if (boundaryUnsubRef.current) return;  // Already subscribed.
    boundaryUnsubRef.current = host.onDeckBoundary((event) => {
      if (stateRef.current !== 'recording' && stateRef.current !== 'arming') return;
      const early = earlyWrapsRef.current;
      if (early) {
        // Without its time nobody could say whether it lies in the take.
        if (event.boundaryHostTimeNs !== undefined && event.boundaryHostTimeNs >= 0) early.push(event.boundaryHostTimeNs);
        return;
      }
      // Every wrap ends a take, the first one too: each pass is a take of its own, and none is hidden behind another.
      if (stateRef.current === 'arming') { stateRef.current = 'recording'; setState('recording'); }
      // The time at which the wrap was heard, when the engine says it: the cut is then exact. Without it the cut is
      // where the recorder is when this call arrives, 5 to 50 ms later.
      mark(event.boundaryHostTimeNs);
    });
  }, [host, mark]);

  const unsubscribeBoundaryListener = useCallback(() => {
    if (boundaryUnsubRef.current) {
      boundaryUnsubRef.current();
      boundaryUnsubRef.current = null;
    }
  }, []);

  const start = useCallback(
    async (deviceId: string): Promise<boolean> => {
      if (stateRef.current !== 'idle' && stateRef.current !== 'error') {
        return false;
      }
      setError(null);
      setChunksFinalized(0);
      chunksBufferRef.current = [];
      // Now, not at the next render: a recording can end by itself before that, and its end would go unheard.
      stateRef.current = 'arming';
      setState('arming');
      // A Stop, or an end, that came while the start was on its way has the last word.
      const over = (): boolean => (stateRef.current as RecorderState) !== 'arming';
      try {
        // From before the start is asked for: the input runs a little before the answer is here, and a wrap in between
        // would leave two passes in one take.
        const early: number[] = [];
        earlyWrapsRef.current = early;
        subscribeBoundaryListener();
        await host.startTrackRecording(deviceId);
        if (earlyWrapsRef.current === early) earlyWrapsRef.current = null;
        // Each by its own time. One from before the take's first frame cuts nothing.
        for (const [i, time] of early.entries()) {
          if (i > 0) await new Promise<void>((resolve) => setTimeout(resolve, MARK_GAP_MS));
          if (over() && (stateRef.current as RecorderState) !== 'recording') return false;
          mark(time);
        }
        return !over() || (stateRef.current as RecorderState) === 'recording';
      } catch (err: unknown) {
        if (over()) return false;
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setState('error');
        unsubscribeBoundaryListener();
        return false;
      }
    },
    [host, mark, subscribeBoundaryListener, unsubscribeBoundaryListener]
  );

  const endSession = useCallback(async (): Promise<void> => {
    if (stateRef.current !== 'recording' && stateRef.current !== 'arming') {
      return;
    }
    // Now, not at the next render: Stop also stops the deck, and that calls stop() again before React has rendered. The
    // second call found no recording, put the hook in 'error', and the finished takes were dropped.
    stateRef.current = 'stopping';
    setState('stopping');
    unsubscribeBoundaryListener();
    try {
      // A Stop that is refused must not cost the passes that are already finished.
      let refusal: unknown = null;
      await host.stopTrackRecording().catch((err: unknown) => { refusal = err ?? new Error('The recording could not be stopped.'); });

      // The final chunk arrives via the host's event channel. The engine
      // emits the broadcast on the IPC thread synchronously from the
      // stopRecording RPC handler (see IPCServer.cpp), but the renderer
      // sees it as an async event — wait briefly so the buffer captures
      // it before we flush.
      await new Promise<void>((resolve) => setTimeout(resolve, FINAL_CHUNK_WAIT_MS));

      // Snapshot + flush. Reset buffer BEFORE invoking the callback so
      // any errors in the caller don't leak into the next session.
      const snapshot = chunksBufferRef.current.slice();
      chunksBufferRef.current = [];

      try {
        if (snapshot.length > 0 || !refusal) await onSessionFinalizedRef.current(snapshot);
      } catch (cbErr) {
        console.error('[useRecorder] onSessionFinalized handler threw:', cbErr);
      }
      if (refusal) throw refusal;

      setState('idle');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setState('error');
    }
  }, [host, unsubscribeBoundaryListener]);
  /** A second Stop waits for the first. */
  const stop = useCallback((): Promise<void> => {
    stoppingRef.current ??= endSession().finally(() => { stoppingRef.current = null; });
    return stoppingRef.current;
  }, [endSession]);
  stopRef.current = stop;

  const cancel = useCallback(async (): Promise<void> => {
    if (stateRef.current === 'idle' || stateRef.current === 'error') {
      return;
    }
    unsubscribeBoundaryListener();
    try {
      await host.stopTrackRecording();
    } catch {
      // Best-effort cleanup; ignore errors on cancel.
    }
    // Drop buffered chunks — cancel intentionally does NOT fire
    // onSessionFinalized.
    chunksBufferRef.current = [];
    setChunksFinalized(0);
    setState('idle');
    setError(null);
  }, [host, unsubscribeBoundaryListener]);

  // The engine ended the recording (the input was unplugged, the disk is full, ...): the session ends as with Stop, so
  // the button goes off and the takes that were made are placed.
  useEffect(() => host.onRecordingEnded?.(() => void stop()), [host, stop]);

  useEffect(() => unsubscribeBoundaryListener, [host, unsubscribeBoundaryListener]);

  return { state, error, chunksFinalized, start, stop, cancel };
}
