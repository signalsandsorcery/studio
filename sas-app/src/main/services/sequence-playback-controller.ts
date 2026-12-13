/**
 * SequencePlaybackController — Phase 3 #2.
 *
 * Single owner of sequence playback orchestration on loop-b. Today this
 * logic is split across:
 *   - C++ SimpleLoopPlayer (queue swap at bar boundary, transition events)
 *   - PerformanceStackContext (poll-based advance, individual click queue,
 *     sequence wrap-around, repeat counts)
 *   - PlaybackRuleEngine (deck mutual exclusivity, queue-clear on stop)
 *
 * The split is the root cause of the "scene skipped" race + the "individual
 * click during sequence" hijack bug that the playback-rules document
 * (R13.4) calls out. This service consolidates them behind one interface.
 *
 * STATUS: Scaffold. The interface + state machine are defined here so
 * callers and tests can wire against them. The renderer migration from
 * the embedded PerformanceStackContext logic to this service is a
 * follow-up tracked under Phase 3 #2 in the playback plan — that
 * migration is high-blast-radius (61 PerformanceStackContext tests
 * depend on the current shape) and is intentionally separated from the
 * scaffold to keep this commit focused.
 *
 * Concrete behaviors locked in by this scaffold:
 *   - startSequence loads stack and begins from item 0.
 *   - stopSequence clears queue (R10.4) and zeroes the cursor.
 *   - queueAt('next-bar') overlays an individual click; the swap fires
 *     when the engine emits its next TransitionEvent.
 *   - After the swap, the stack cursor moves to the queued item's stack
 *     index (R13.4 sequence-resume-from-clicked-position).
 */

export interface SequenceItem {
  /** Stack index — 0-based position of this item in the stack. */
  index: number;
  /** Scene or transition. */
  type: 'scene' | 'transition';
  /** DB UUID. */
  id: string;
  /** Number of bar-cycles to play this item before auto-advancing. */
  repeat: number;
}

export interface SequenceState {
  /** True while a sequence is running. */
  running: boolean;
  /** Stack index of the item currently playing on loop-b. */
  currentIndex: number | null;
  /** Stack index of the queued item, if any. */
  queuedIndex: number | null;
  /** True if the queued item came from an individual click rather than
   *  the sequencer's natural advance. After the swap the cursor jumps to
   *  this item rather than incrementing from current. */
  queuedFromClick: boolean;
  /** How many full loop-cycles the current item has completed. */
  loopsCompleted: number;
}

const INITIAL_STATE: SequenceState = {
  running: false,
  currentIndex: null,
  queuedIndex: null,
  queuedFromClick: false,
  loopsCompleted: 0,
};

export type SequenceStateListener = (state: SequenceState) => void;

export class SequencePlaybackController {
  private state: SequenceState = { ...INITIAL_STATE };
  private stack: SequenceItem[] = [];
  private listeners = new Set<SequenceStateListener>();

  /** Subscribe to state changes. Returns unsubscribe. */
  subscribe(listener: SequenceStateListener): () => void {
    this.listeners.add(listener);
    try {
      listener(this.state);
    } catch (err) {
      console.error('[SequencePlaybackController] subscribe replay threw:', err);
    }
    return () => { this.listeners.delete(listener); };
  }

  getState(): SequenceState {
    return { ...this.state };
  }

  getStack(): readonly SequenceItem[] {
    return this.stack;
  }

  /** Start a sequence from the beginning of the given stack. */
  startSequence(stack: SequenceItem[]): void {
    if (stack.length === 0) return;
    this.stack = [...stack];
    this.setState({
      running: true,
      currentIndex: 0,
      queuedIndex: stack.length > 1 ? 1 : null,
      queuedFromClick: false,
      loopsCompleted: 0,
    });
  }

  /**
   * Stop the sequence. Per R10.4 stop is a CLEAN reset — the queue is
   * cleared so a subsequent startSequence begins from item 0 rather
   * than resuming a stale queue entry.
   */
  stopSequence(): void {
    this.stack = [];
    this.setState({ ...INITIAL_STATE });
  }

  /**
   * R13.4 — User clicked an individual item while the sequence was
   * running. Queue it for the next bar boundary; the active item keeps
   * playing. After the engine swap, the sequence cursor jumps to the
   * clicked item's stack position.
   */
  queueAt(item: SequenceItem, when: 'next-bar'): void {
    void when; // Future: support 'now' / 'next-loop' if needed.
    if (!this.state.running) return;
    this.setState({
      ...this.state,
      queuedIndex: item.index,
      queuedFromClick: true,
    });
  }

  /**
   * Called when the C++ engine emits a TransitionEvent (queue swap
   * completed). Promotes the queued item to current, then re-arms the
   * queue with the next-natural item from the stack.
   */
  onTransitionSwap(): void {
    if (!this.state.running) return;
    const queued = this.state.queuedIndex;
    if (queued === null) return;

    // Per R13.4: if the queued item came from a click, the cursor jumps
    // to that index. Otherwise it just advances to the queued one.
    const newCurrent = queued;
    const nextNatural = this.computeNextNatural(newCurrent);
    this.setState({
      running: true,
      currentIndex: newCurrent,
      queuedIndex: nextNatural,
      queuedFromClick: false,
      loopsCompleted: 0,
    });
  }

  /**
   * Increment the loop counter for the current item. When it reaches the
   * item's `repeat`, the queue's current state is the natural advance.
   * Used by the renderer's bar-boundary callback today; will be
   * subsumed by C++ events once the push channel is consumed.
   */
  onLoopComplete(): void {
    if (!this.state.running || this.state.currentIndex === null) return;
    const newLoops = this.state.loopsCompleted + 1;
    this.setState({ ...this.state, loopsCompleted: newLoops });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private computeNextNatural(fromIndex: number): number | null {
    if (this.stack.length === 0) return null;
    return (fromIndex + 1) % this.stack.length;
  }

  private setState(next: SequenceState): void {
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch (err) {
        console.error('[SequencePlaybackController] listener threw:', err);
      }
    }
  }
}

let singleton: SequencePlaybackController | null = null;

export function getSequencePlaybackController(): SequencePlaybackController {
  if (!singleton) singleton = new SequencePlaybackController();
  return singleton;
}

/** Test-only — drops the singleton so each test starts clean. */
export function resetSequencePlaybackControllerForTests(): void {
  singleton = null;
}
