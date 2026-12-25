import type { BridgeResult } from '../bridge-interface';
import type {
  PerformanceDeckRenderOptions,
  PerformanceDeckRenderResult,
  SceneRenderCancelResult,
  PerformanceDeckState,
  PreviewPlayerState,
  MusicalPosition,
  QueuedLoopInfo,
  EnginePerformanceMetrics,
  TransitionEvent,
} from '../engine-client';
import type { EngineClientCore } from '../engine-client-core';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { retryWhileEngineBusy, STOP_RETRY } from '../engine-busy';
import { RPC_TIMEOUT } from '../bridge-interface';
import { annotateSandboxSilencedRender } from '../render-sandbox-silenced';
import { annotateCoreRenderAnswers } from '../render-core-answers';
import { noteSceneRenderStarted } from '../scene-render-activity';

/**
 * S-522: `scene.renderOnly {register}` (sas-engine-core `media.rs` `parse_register`, strict): a stem of the layer
 * `trackId` of `sceneId` under the app's `recipe` (1-256 bytes, never `stems/...`). `options.trackIds` must be exactly
 * `[trackId]`. The reply gains `registered {kind, sceneId, trackId, recipe, key, basis, path}`.
 */
export interface SceneRenderRegister {
  kind: 'stem';
  sceneId: string;
  trackId: string;
  recipe: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Scene-render + performance-deck methods (scene.renderOnly, performanceDeck.*,
 * preview-player, queue/musical-position, engine.getPerformanceMetrics) for
 * EngineClient, extracted as a mixin from engine-client.ts (god-file split
 * W8). The perf-deck domain types stay exported from engine-client.ts (five
 * external modules import them from there); this mixin re-imports them type-only.
 */
export function PerformanceRenderMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {

  // ============================================
  // Scene Rendering (render-only, no loading)
  // ============================================

  /**
   * Render a scene to WAV file without loading to any player
   *
   * This renders the scene to a cached WAV file but does NOT load it into
   * the performance deck. Use this for background rendering while something
   * else is playing, to avoid stopping playback.
   *
   * @param sceneId ID of the scene to render
   * @param options Render options (sample rate, bit depth, duration, etc.)
   * @returns Render result with output path if successful
   */
  async sceneRenderOnly(
    sceneId: string,
    options?: PerformanceDeckRenderOptions,
    register?: SceneRenderRegister
  ): Promise<BridgeResult<PerformanceDeckRenderResult>> {
    const params: Record<string, unknown> = { sceneId };
    if (options) {
      params.options = options;
    }
    // S-522 (ADR 0008 D9): the Rust core registers the layer's render into the package's media index. Only core
    // projects send it (the C++ engine ignores unknown params, but no legacy caller passes one).
    if (register) {
      params.register = register;
    }
    // Renders can take 5-30s with plugin warm-up + offline render + RMS analysis
    // pass; the default 5s RPC timeout is too short and causes silent failures.
    // S-262: a sandboxed plugin that dropped out is logged, and its refusal named.
    // S-333: counted while in flight — the engine refuses every start meanwhile (a deck Play checks first).
    const renderDone = noteSceneRenderStarted();
    let result: BridgeResult<PerformanceDeckRenderResult>;
    try {
      result = await this.callMethodWithTimeout<PerformanceDeckRenderResult>('scene.renderOnly', params, 60000);
    } finally {
      renderDone();
    }
    // S-241: we stopped waiting, so the engine must stop rendering too (a cancellable render only).
    if (!result.ok && result.errorCode === RPC_TIMEOUT && options?.cancelToken) {
      void this.sceneRenderCancel(options.cancelToken).catch(() => undefined);
    }
    // S-821: the core's R5 `internal` refusal (its own error) in plain words.
    return annotateCoreRenderAnswers(annotateSandboxSilencedRender(result, `scene.renderOnly ${sceneId}`), `scene.renderOnly ${sceneId}`);
  }

  /**
   * S-241: stop the running `scene.renderOnly` that carries this `cancelToken` — answered on the engine's
   * IPC reader thread, so it lands while the render holds the message thread (the render then replies
   * `{success: false, cancelled: true, errorCode: 'RENDER_CANCELLED'}` within ~0.1–0.2 s). A cancel
   * that arrives before its render starts is remembered for 5 s.
   */
  async sceneRenderCancel(cancelToken: string): Promise<BridgeResult<SceneRenderCancelResult>> {
    return this.callMethodWithTimeout<SceneRenderCancelResult>('scene.renderCancel', { cancelToken }, 5000);
  }

  // ============================================
  // Performance Deck (Option E: Bounce + Simple Player)
  // ============================================

  /**
   * Load a scene to the performance deck (loop-b) via offline render
   *
   * This renders the scene to a WAV file and loads it into the SimpleLoopPlayer
   * for independent playback. The performance deck operates completely
   * independently of the main transport.
   *
   * @param sceneId ID of the scene to render and load
   * @param options Render options (sample rate, bit depth, duration, etc.)
   */
  async performanceDeckLoadScene(
    sceneId: string,
    options?: PerformanceDeckRenderOptions
  ): Promise<BridgeResult<PerformanceDeckRenderResult>> {
    const params: Record<string, unknown> = { sceneId };
    if (options) {
      params.options = options;
    }
    // Renders can take 5-30s with plugin warm-up + offline render + RMS analysis
    // pass; the default 5s RPC timeout is too short and causes silent failures.
    // S-333: a loop-b load renders its scene — counted while in flight, as scene.renderOnly is.
    const renderDone = noteSceneRenderStarted();
    try {
      return annotateSandboxSilencedRender(
        await this.callMethodWithTimeout<PerformanceDeckRenderResult>('performanceDeck.loadScene', params, 60000),
        `performanceDeck.loadScene ${sceneId}`
      );
    } finally {
      renderDone();
    }
  }

  /**
   * Load a pre-rendered WAV file to the performance deck (for cache restore or scene switching)
   *
   * This loads an existing WAV file into the SimpleLoopPlayer without re-rendering.
   * Used to restore cached renders on app restart or when switching between scenes.
   *
   * @param filePath Path to the WAV file to load
   * @param sceneId Optional scene ID to track which scene is loaded
   */
  async performanceDeckLoadFile(
    filePath: string,
    sceneId?: string
  ): Promise<BridgeResult<{ success: boolean; durationSeconds?: number; filePath?: string; sceneId?: string }>> {
    return this.callMethod<{ success: boolean; durationSeconds?: number; filePath?: string; sceneId?: string }>(
      'performanceDeck.loadFile',
      { filePath, sceneId }
    );
  }

  /**
   * Start playback on the performance deck
   *
   * The performance deck operates independently of the main transport,
   * so this will not affect loop-a or transition deck playback.
   */
  async performanceDeckPlay(): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('performanceDeck.play');
  }

  /**
   * Stop playback and reset position on the performance deck
   *
   * This stops playback and resets the position to the beginning.
   */
  async performanceDeckStopAndReset(): Promise<BridgeResult<{ success: boolean }>> {
    // S-130: a Stop is never refused — retried through an engine stall until it lands.
    return retryWhileEngineBusy(() => this.callMethod<{ success: boolean }>('performanceDeck.stopAndReset'), STOP_RETRY);
  }

  /**
   * Get the current state of the performance deck
   */
  async performanceDeckGetState(): Promise<BridgeResult<PerformanceDeckState>> {
    return this.callMethod<PerformanceDeckState>('performanceDeck.getState');
  }

  /**
   * Coalesced performance-deck state read for the renderer's continuous
   * sync poll (PerformanceStackContext, 200ms). Identical data to
   * performanceDeckGetState() but, when a probe is already in flight, returns
   * the last value immediately instead of enqueuing another request — so the
   * always-on poll can't pile up behind a busy engine message thread (e.g. a
   * plugin editor loading a Serum preset).
   *
   * DISPLAY/sync polling only. Control-flow callers (PlaybackWatchdog, the
   * deck:play readiness gate) must keep using performanceDeckGetState() for
   * guaranteed fresh reads.
   */
  async performanceDeckGetStatePolled(): Promise<BridgeResult<PerformanceDeckState>> {
    return this.callCoalescedRead<PerformanceDeckState>('performanceDeck.getState');
  }

  // ============================================
  // Performance Deck Queue & Musical Position (Phase 2)
  // ============================================

  /**
   * Queue a loop for seamless transition at the next bar 1 boundary
   *
   * When the current loop wraps back to bar 1, the queued loop
   * will be loaded and start playing seamlessly.
   *
   * @param filePath Path to the WAV file to queue
   * @param bpm BPM for the queued loop
   * @param barCount Number of bars in the queued loop
   * @param sceneId Optional scene/transition ID for tracking
   * @param timeSignature Optional meter of the QUEUED loop as "N/D". Applied
   *                      atomically with bpm/barCount at the swap boundary so
   *                      cross-meter handoffs land on the incoming loop's own
   *                      grid. Omitted → wire params omitted (engine default
   *                      4/4; old-engine compatible).
   */
  async performanceDeckQueueLoop(
    filePath: string,
    bpm: number,
    barCount: number,
    sceneId?: string,
    timeSignature?: string
  ): Promise<BridgeResult<{
    success: boolean;
    filePath: string;
    bpm: number;
    barCount: number;
    sceneId: string;
    timeSigNumerator?: number;
    timeSigDenominator?: number;
  }>> {
    const params: Record<string, unknown> = { filePath, bpm, barCount, sceneId: sceneId || '' };
    if (timeSignature !== undefined) {
      // Single string→num/den conversion point for this wrapper.
      const meter = tryParseTimeSignature(timeSignature);
      if (!meter) {
        return {
          ok: false,
          error: `Invalid time signature '${timeSignature}' — expected "N/D" (e.g. "3/4")`,
        };
      }
      params.timeSigNumerator = meter.num;
      params.timeSigDenominator = meter.den;
    }
    return this.callMethod<{
      success: boolean;
      filePath: string;
      bpm: number;
      barCount: number;
      sceneId: string;
      timeSigNumerator?: number;
      timeSigDenominator?: number;
    }>('performanceDeck.queueLoop', params);
  }

  /**
   * Clear the queued loop
   * @returns The scene ID of the cleared queue (empty if no queue)
   */
  async performanceDeckClearQueue(): Promise<BridgeResult<{ success: boolean; clearedSceneId: string }>> {
    return this.callMethod<{ success: boolean; clearedSceneId: string }>('performanceDeck.clearQueue');
  }

  /**
   * Get the current musical position (bar, beat, countdown)
   */
  async performanceDeckGetMusicalPosition(): Promise<BridgeResult<MusicalPosition>> {
    return this.callMethod<MusicalPosition>('performanceDeck.getMusicalPosition');
  }

  /**
   * Coalesced musical-position read for the renderer's countdown poll
   * (PerformanceStackContext, 100ms — the hottest renderer→engine poll). Same
   * data as performanceDeckGetMusicalPosition() but, when a probe is already in
   * flight, returns the last value immediately instead of enqueuing another
   * request. This is the dominant source of the request backlog that forms when
   * a third-party plugin editor wedges the engine message thread; coalescing
   * caps it at one outstanding probe. DISPLAY polling only.
   */
  async performanceDeckGetMusicalPositionPolled(): Promise<BridgeResult<MusicalPosition>> {
    return this.callCoalescedRead<MusicalPosition>('performanceDeck.getMusicalPosition');
  }

  /**
   * Get info about the queued loop
   */
  async performanceDeckGetQueuedLoopInfo(): Promise<BridgeResult<QueuedLoopInfo>> {
    return this.callMethod<QueuedLoopInfo>('performanceDeck.getQueuedLoopInfo');
  }

  /**
   * Set BPM for musical position tracking
   *
   * @param bpm Beats per minute (20-960)
   */
  async performanceDeckSetBPM(bpm: number): Promise<BridgeResult<{ success: boolean; bpm: number }>> {
    return this.callMethod<{ success: boolean; bpm: number }>(
      'performanceDeck.setBPM',
      { bpm }
    );
  }

  /**
   * Set the deck-wide playback gain (linear; 1.0 = unity). The app applies the
   * currently-live render card's volume on load/play.
   */
  async performanceDeckSetGain(gain: number): Promise<BridgeResult<{ success: boolean; gain: number }>> {
    return this.callMethod<{ success: boolean; gain: number }>(
      'performanceDeck.setGain',
      { gain }
    );
  }

  /**
   * Set bar count for musical position tracking
   *
   * @param barCount Number of bars in the loop
   */
  async performanceDeckSetBarCount(
    barCount: number
  ): Promise<BridgeResult<{ success: boolean; barCount: number }>> {
    return this.callMethod<{ success: boolean; barCount: number }>(
      'performanceDeck.setBarCount',
      { barCount }
    );
  }

  /**
   * Set the time signature for the performance deck's loop/position math.
   * Loop length uses quarterNotesPerBar = num × 4 / den (BPM always counts
   * quarter notes); the beat display counts denominator units 1..num.
   * Pushed beside performanceDeckSetBPM/SetBarCount wherever a scene's meter
   * is known — 4/4 is a no-op on the engine side (dark-ship safe).
   *
   * @param numerator Time signature numerator (e.g. 6 for 6/8)
   * @param denominator Time signature denominator (e.g. 8 for 6/8)
   */
  async performanceDeckSetTimeSignature(
    numerator: number,
    denominator: number
  ): Promise<BridgeResult<{ success: boolean; timeSigNumerator: number; timeSigDenominator: number }>> {
    if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || numerator <= 0 || denominator <= 0) {
      return {
        ok: false,
        error: `Time signature must be positive integers (got ${numerator}/${denominator})`,
      };
    }
    return this.callMethod<{ success: boolean; timeSigNumerator: number; timeSigDenominator: number }>(
      'performanceDeck.setTimeSignature',
      { timeSigNumerator: numerator, timeSigDenominator: denominator }
    );
  }

  /**
   * Get the current scene ID loaded in the performance deck
   */
  async performanceDeckGetCurrentSceneId(): Promise<BridgeResult<{ success: boolean; sceneId: string | null }>> {
    return this.callMethod<{ success: boolean; sceneId: string | null }>(
      'performanceDeck.getCurrentSceneId'
    );
  }

  /**
   * Set the current scene ID (for direct load without queueing)
   *
   * @param sceneId Scene/transition ID to set as current
   */
  async performanceDeckSetCurrentSceneId(
    sceneId: string
  ): Promise<BridgeResult<{ success: boolean; sceneId: string }>> {
    return this.callMethod<{ success: boolean; sceneId: string }>(
      'performanceDeck.setCurrentSceneId',
      { sceneId }
    );
  }

  /**
   * Check for transition event (polling endpoint)
   *
   * Returns event details if a transition occurred at a bar boundary.
   * Clears the event flag after reading, so call once per transition.
   *
   * @returns TransitionEvent with occurred=true if a transition happened
   */
  async performanceDeckCheckTransitionEvent(): Promise<BridgeResult<TransitionEvent>> {
    return this.callMethod<TransitionEvent>('performanceDeck.checkTransitionEvent');
  }

  // ============================================
  // Preview Player (one-shot sample audition through cue output)
  // ============================================
  //
  // These methods drive a SECOND SimpleLoopPlayer instance owned by the
  // C++ DeckManager. The class is shared with the performance deck above —
  // only the instance is different. The preview player is configured as
  // one-shot (loopEnabled=false) and is routed to the cue (headphone)
  // channels by the audio routing apply path on the host side.
  //
  // Preview is independent of loop-b: starting/stopping a preview never
  // affects the performance deck and vice versa.

  /**
   * Resample a file to the engine's device sample rate when it doesn't already
   * match, returning the path to hand the preview player. This mirrors the
   * `addAudioClip` chokepoint in `engine-mixins/audio.ts`: the preview
   * `SimpleLoopPlayer` plays 1:1 against the device clock with NO resampling, so
   * a file whose native rate differs from the device (e.g. a 44.1 kHz library
   * loop on a 48 kHz device) auditions ~8.8% fast — wrong tempo + an early tail
   * — even when its clip-add counterpart sounds correct. Routes through the
   * shared `ensureFileMatchesSampleRate` helper (content-addressed cache, shared
   * with the clip-add path, so preview warms the cache for import and vice
   * versa). Fail-safe: returns the original path on any error.
   *
   * Sources the device rate via the `audio.getEngineSampleRate` RPC directly
   * (through the base `callMethod`) rather than the `getEngineSampleRate()`
   * accessor module — that module imports `engine-client`, which composes
   * this very mixin, so the import would create a circular type reference.
   *
   * NOTE the name: `engine-mixins/audio.ts` already declares a `private`
   * `resampleToDeviceRate`, and both mixins compose into the same
   * `EngineClient` hierarchy. Two `private` members of the same name across a
   * class hierarchy is a TS extension conflict that collapses the whole composed
   * type — hence the distinct `resamplePreviewToDeviceRate` name here.
   */
  private async resamplePreviewToDeviceRate(filePath: string): Promise<string> {
    try {
      const srRes = await this.callMethod<{ sampleRate: number }>('audio.getEngineSampleRate');
      const rate =
        srRes.ok && srRes.data && typeof srRes.data.sampleRate === 'number'
          ? srRes.data.sampleRate
          : 0;
      if (rate <= 0) return filePath;
      const { ensureFileMatchesSampleRate } = await import('../../main/services/audio-resample');
      return await ensureFileMatchesSampleRate(filePath, rate);
    } catch {
      return filePath;
    }
  }

  /**
   * Load an arbitrary audio file into the preview player. Does NOT start
   * playback — call previewPlay() afterwards. Loading replaces whatever
   * was previously loaded; the player resets to position 0.
   *
   * Resamples to the device rate first (see resampleToDeviceRate) so the
   * one-shot preview auditions at the file's true tempo.
   */
  async previewLoadFile(
    filePath: string
  ): Promise<BridgeResult<{ success: boolean; durationSeconds?: number; filePath?: string }>> {
    let sound: string;
    try {
      const { soundFileForEngine } = await import('../../main/services/sound-file-for-engine');
      sound = await soundFileForEngine(filePath);
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), errorCode: 'AUDIO_FILE_UNREADABLE' };
    }
    const finalPath = await this.resamplePreviewToDeviceRate(sound);
    return this.callMethod<{ success: boolean; durationSeconds?: number; filePath?: string }>(
      'preview.loadFile',
      { filePath: finalPath }
    );
  }

  /**
   * Start preview playback from the current position.
   */
  async previewPlay(): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('preview.play');
  }

  /**
   * Stop preview playback. Position is NOT reset.
   */
  async previewStop(): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('preview.stop');
  }

  /**
   * Stop preview playback and reset position to the beginning.
   */
  async previewStopAndReset(): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('preview.stopAndReset');
  }

  /**
   * Get the current state of the preview player (playing, position, etc.).
   */
  async previewGetState(): Promise<BridgeResult<PreviewPlayerState>> {
    return this.callMethod<PreviewPlayerState>('preview.getState');
  }

  // ============================================
  // Engine Performance Metrics
  // ============================================

  /**
   * Get real-time performance metrics from the C++ engine.
   * Returns CPU usage, xrun count, buffer info, track/scene counts,
   * command queue utilization, and deck playback state.
   * Coalesced — the health monitor polls this every ~2s and it must never
   * queue behind a stalled message thread.
   */
  async getPerformanceMetrics(): Promise<BridgeResult<EnginePerformanceMetrics>> {
    return this.callCoalescedRead<EnginePerformanceMetrics>('engine.getPerformanceMetrics');
  }
  };
}
