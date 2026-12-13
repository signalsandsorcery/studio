/**
 * Performance Queue Service
 *
 * Manages the playback queue for the performance deck (loop-b).
 * Provides a hybrid architecture where TypeScript manages render readiness
 * and C++ handles sample-accurate playback timing.
 *
 * Key responsibilities:
 * - Queue scenes/transitions for playback at bar boundaries
 * - Check render readiness before queueing to C++
 * - Poll for transition events from C++
 * - Maintain UI-compatible state for React contexts
 */

import { getSharedEngine, TransitionEvent } from '../../audio-engine/engine-client';

/**
 * Item type for queue - can be a scene or transition
 */
export type QueuedItemType = 'scene' | 'transition';

/**
 * Render status for a queued item
 */
export type RenderStatus = 'pending' | 'rendering' | 'ready' | 'error';

/**
 * Queued item in the performance deck queue
 */
export interface QueuedItem {
  type: QueuedItemType;
  id: string;
  renderPath?: string;
  renderStatus: RenderStatus;
  bpm: number;
  bars: number;
  /**
   * Meter ("N/D") of the queued loop — the scene's/transition's
   * loop_sections.time_signature. Handed to performanceDeck.queueLoop so the
   * engine applies it atomically with bpm/barCount at the swap boundary
   * (cross-meter handoffs land on the incoming loop's own grid). Absent =
   * 4/4 (wire params omitted; engine default).
   */
  timeSignature?: string;
  error?: string;
}

/**
 * Current state of the performance queue
 */
export interface PerformanceQueueState {
  currentlyPlaying: QueuedItem | null;
  queuedItem: QueuedItem | null;
  isPolling: boolean;
  lastTransitionTime: number | null;
  lastTransitionEvent: TransitionEvent | null;
}

/**
 * Result of a queue operation
 */
export interface QueueResult {
  success: boolean;
  error?: string;
  queuedItem?: QueuedItem;
  needsRender?: boolean;
}

/**
 * Event listener for queue state changes
 */
export type QueueStateListener = (state: PerformanceQueueState) => void;

/**
 * Performance Queue Service
 *
 * Manages queueing for the performance deck with render-aware transitions.
 */
export class PerformanceQueueService {
  private state: PerformanceQueueState = {
    currentlyPlaying: null,
    queuedItem: null,
    isPolling: false,
    lastTransitionTime: null,
    lastTransitionEvent: null,
  };

  private pollingInterval: NodeJS.Timeout | null = null;
  private listeners: Set<QueueStateListener> = new Set();

  // Polling configuration
  private readonly POLL_INTERVAL_MS = 200; // 200ms - balances responsiveness with RPC load (aligned with UI refresh rate)

  /**
   * Get the current queue state
   */
  getState(): PerformanceQueueState {
    return { ...this.state };
  }

  /**
   * Add a listener for state changes
   */
  addListener(listener: QueueStateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Notify all listeners of state change
   */
  private notifyListeners(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (error) {
        console.error('[PerformanceQueueService] Listener error:', error);
      }
    }
  }

  /**
   * Update state and notify listeners
   */
  private setState(updates: Partial<PerformanceQueueState>): void {
    this.state = { ...this.state, ...updates };
    this.notifyListeners();
  }

  // queueScene / queueTransition (the renders-table lookup before queueing) read the retired music DB (D-672) and had no
  // production caller left: core Deck B queues a bounced file directly (queueFile, core-perf-deck.ts). onRenderComplete /
  // onRenderFailed only finished the items they left pending, and went with them.


  /**
   * Queue a render to the C++ engine
   *
   * @param id Scene or transition ID
   * @param type 'scene' or 'transition'
   * @param filePath Path to the rendered WAV file
   * @param bpm BPM for the loop
   * @param bars Number of bars
   * @param timeSignature Optional meter ("N/D"); omitted = 4/4 (wire params omitted)
   */
  private async queueToEngine(
    id: string,
    type: QueuedItemType,
    filePath: string,
    bpm: number,
    bars: number,
    timeSignature?: string
  ): Promise<QueueResult> {
    console.log('[PerformanceQueueService] queueToEngine:', { id, type, filePath, bpm, bars, timeSignature });

    try {
      // Check engine load before queueing
      const { waitForEngineReady } = await import('./engine-load-guard');
      await waitForEngineReady();

      const engine = await getSharedEngine();
      const result = await engine.performanceDeckQueueLoop(filePath, bpm, bars, id, timeSignature);

      if (!result.ok) {
        console.error('[PerformanceQueueService] Failed to queue to engine:', result.error);
        return { success: false, error: result.error };
      }
      // S-468 (S-460 #2): a missing or unreadable file is `{success:false}` INSIDE an ok reply
      // (SimpleLoopPlayer.cpp:784-822); the other fields only echo the request. Not queued.
      if (result.data?.success === false) {
        const error = `The engine could not queue "${filePath}": the file is missing or unreadable`;
        console.error(`[PerformanceQueueService] ${error}`);
        return { success: false, error };
      }

      // Update state with queued item
      const queuedItem: QueuedItem = {
        type,
        id,
        renderPath: filePath,
        renderStatus: 'ready',
        bpm,
        bars,
        timeSignature,
      };

      this.setState({ queuedItem });

      console.log('[PerformanceQueueService] Successfully queued to engine:', id);
      return { success: true, queuedItem };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('[PerformanceQueueService] Error queueing to engine:', errorMessage);
      return { success: false, error: errorMessage };
    }
  }

  /**
   * S-642: queue an already-rendered file (a core project's render: the core renders and caches it itself, so the
   * music DB's render cache is never asked). The same engine call and state as a cached render's queue.
   */
  async queueFile(
    id: string,
    type: QueuedItemType,
    filePath: string,
    bpm: number,
    bars: number,
    timeSignature?: string
  ): Promise<QueueResult> {
    return this.queueToEngine(id, type, filePath, bpm, bars, timeSignature);
  }

  /**
   * A swap the engine reported (`performanceDeck.checkTransitionEvent`): the queued item becomes the playing one.
   * The poller's own step, public for readers that observe the swap themselves (S-642: a core project's queue read).
   */
  noteTransition(event: TransitionEvent): void {
    const queuedItem = this.state.queuedItem;
    if (queuedItem && queuedItem.id === event.newSceneId) {
      this.setState({
        currentlyPlaying: queuedItem,
        queuedItem: null,
        lastTransitionTime: Date.now(),
        lastTransitionEvent: event,
      });
    } else {
      // Transition occurred but we don't have a matching queued item
      // Update based on the event data
      this.setState({
        currentlyPlaying: {
          type: 'scene', // Assume scene if we don't know
          id: event.newSceneId,
          renderStatus: 'ready',
          bpm: this.state.queuedItem?.bpm ?? 120,
          bars: this.state.queuedItem?.bars ?? 4,
        },
        queuedItem: null,
        lastTransitionTime: Date.now(),
        lastTransitionEvent: event,
      });
    }
  }

  /**
   * Clear the current queue
   */
  async clearQueue(): Promise<void> {
    console.log('[PerformanceQueueService] clearQueue called');

    try {
      const engine = await getSharedEngine();
      const result = await engine.performanceDeckClearQueue();

      if (!result.ok) {
        console.error('[PerformanceQueueService] Failed to clear queue:', result.error);
      }
    } catch (error) {
      console.error('[PerformanceQueueService] Error clearing queue:', error);
    }

    this.setState({ queuedItem: null });
  }

  /**
   * Start polling for transition events from C++
   *
   * Polls the C++ engine every POLL_INTERVAL_MS to detect when a transition
   * has occurred at a bar boundary.
   */
  startPolling(): void {
    if (this.pollingInterval) {
      console.log('[PerformanceQueueService] Already polling');
      return;
    }

    console.log('[PerformanceQueueService] Starting transition event polling');

    this.setState({ isPolling: true });

    this.pollingInterval = setInterval(async () => {
      await this.pollTransitionEvent();
    }, this.POLL_INTERVAL_MS);
  }

  /**
   * Stop polling for transition events
   */
  stopPolling(): void {
    if (!this.pollingInterval) {
      return;
    }

    console.log('[PerformanceQueueService] Stopping transition event polling');

    clearInterval(this.pollingInterval);
    this.pollingInterval = null;

    this.setState({ isPolling: false });
  }

  /**
   * Poll for transition event from C++
   */
  private async pollTransitionEvent(): Promise<void> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.performanceDeckCheckTransitionEvent();

      if (!result.ok || !result.data?.occurred) {
        return; // No transition occurred
      }

      const event = result.data;
      console.log('[PerformanceQueueService] Transition event detected:', event);

      // Update state: queued item becomes currently playing
      this.noteTransition(event);
    } catch (error) {
      // Silently ignore polling errors (engine might be busy)
    }
  }

  /**
   * Sync state with the C++ engine
   *
   * Call this on startup or after reconnection to ensure TypeScript state
   * matches the actual engine state.
   */
  async syncWithEngine(): Promise<void> {
    console.log('[PerformanceQueueService] Syncing with engine...');

    try {
      const engine = await getSharedEngine();

      // Get current scene ID
      const sceneResult = await engine.performanceDeckGetCurrentSceneId();
      const currentSceneId = sceneResult.ok ? sceneResult.data?.sceneId : null;

      // Get queued loop info
      const queueResult = await engine.performanceDeckGetQueuedLoopInfo();
      const queueInfo = queueResult.ok ? queueResult.data : null;

      // Update state
      if (currentSceneId) {
        this.setState({
          currentlyPlaying: {
            type: 'scene', // Assume scene
            id: currentSceneId,
            renderStatus: 'ready',
            bpm: 120, // Default, will be updated if we have queue info
            bars: 4,
          },
        });
      }

      if (queueInfo?.hasQueuedLoop && queueInfo.sceneId) {
        // The engine echoes the queued loop's meter (older binaries omit it —
        // leave undefined = 4/4).
        const queuedMeter =
          typeof queueInfo.timeSigNumerator === 'number' &&
          typeof queueInfo.timeSigDenominator === 'number'
            ? `${queueInfo.timeSigNumerator}/${queueInfo.timeSigDenominator}`
            : undefined;
        this.setState({
          queuedItem: {
            type: 'scene', // Assume scene
            id: queueInfo.sceneId,
            renderPath: queueInfo.filePath,
            renderStatus: 'ready',
            bpm: queueInfo.bpm ?? 120,
            bars: queueInfo.barCount ?? 4,
            timeSignature: queuedMeter,
          },
        });
      }

      console.log('[PerformanceQueueService] Sync complete:', this.getState());
    } catch (error) {
      console.error('[PerformanceQueueService] Error syncing with engine:', error);
    }
  }

  /**
   * Set the currently playing item (for external state management)
   */
  setCurrentlyPlaying(item: QueuedItem | null): void {
    this.setState({ currentlyPlaying: item });
  }

  /**
   * Update the render status of the queued item
   */
  updateQueuedItemRenderStatus(status: RenderStatus, error?: string): void {
    const queuedItem = this.state.queuedItem;
    if (!queuedItem) {
      return;
    }

    this.setState({
      queuedItem: {
        ...queuedItem,
        renderStatus: status,
        error,
      },
    });
  }
}

// Singleton instance
let performanceQueueServiceInstance: PerformanceQueueService | null = null;

/**
 * Get the shared PerformanceQueueService instance
 */
export function getPerformanceQueueService(): PerformanceQueueService {
  if (!performanceQueueServiceInstance) {
    performanceQueueServiceInstance = new PerformanceQueueService();
  }
  return performanceQueueServiceInstance;
}

/**
 * Reset the shared PerformanceQueueService instance (for testing)
 */
export function resetPerformanceQueueService(): void {
  if (performanceQueueServiceInstance) {
    performanceQueueServiceInstance.stopPolling();
    performanceQueueServiceInstance = null;
  }
}
