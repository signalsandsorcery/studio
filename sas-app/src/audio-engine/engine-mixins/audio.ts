import type { BridgeResult } from '../bridge-interface';
import type { EngineClientCore } from '../engine-client-core';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * S-474 (engine half S-475): the head of the source a clip skips, as `frames` counted at
 * `sampleRate`. The add wrappers convert it to frames of the file the engine actually receives
 * (after the device-rate resample) and send it as `sourceOffsetSamples`.
 */
export interface ClipSourceOffset {
  frames: number;
  sampleRate: number;
}

/** An add's result; `sourceOffsetSamples` (file frames) is set only when a head skip was asked for (0 = none applied). The methods spell it out as `Promise<BridgeResult<…> & …>` so the S-468 unread-result guard still sees them. */
export type AddClipResult = BridgeResult<string> & { sourceOffsetSamples?: number };

/** S-866: the core's recording-store methods (ADR 0010 S-866 amendment section 11). */
export type RecStoreMethod =
  | 'recStore.status'
  | 'recStore.inventory'
  | 'recStore.readSession'
  | 'recStore.resolve'
  | 'recStore.attach'
  | 'recStore.readIntent'
  | 'recStore.findClaim'
  | 'recStore.retireSession'
  | 'recStore.retireChunks'
  | 'recStore.deleteAudio';

let sourceOffsetFallbackLogged = false;

/** @internal test-only */
export function _resetSourceOffsetFallbackLogForTesting(): void {
  sourceOffsetFallbackLogged = false;
}

function logSourceOffsetFallbackOnce(why: string): void {
  if (sourceOffsetFallbackLogged) return;
  sourceOffsetFallbackLogged = true;
  console.warn(`[EngineClient] sourceOffsetSamples not applied (${why}); the clip plays from its first frame at its position`);
}

/**
 * Audio methods (audio.* RPCs: clip ops, device management, recording, input
 * device + latency/gain) for EngineClient, extracted as a mixin from
 * engine-client.ts (god-file split W8). Self-contained — addAudioClip's
 * resampleToDeviceRate helper + getEngineSampleRate live here together. Reaches
 * the transport via the protected callMethod; relative import paths bumped one
 * level for the new engine-mixins/ depth.
 */
export function AudioMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
  /**
   * Add an audio clip to a track.
   * @param trackId - Track ID to add the clip to
   * @param filePath - Absolute path to the audio file
   * @param position - Start position in seconds (default: 0)
   * @returns Result with clip ID on success
   */
  /**
   * @param gainDb Optional clip playback gain in dB. Track freeze passes the
   * trim-to-ceiling compensation (+trim) here so a level-protected stem plays
   * at the live chain's level. 0 = legacy behavior (older engines ignore it).
   */
  async addAudioClip(
    trackId: string,
    filePath: string,
    position: number = 0,
    gainDb: number = 0,
    sourceOffset?: ClipSourceOffset
  ): Promise<BridgeResult<string> & { sourceOffsetSamples?: number }> {
    const finalPath = await this.resampleToDeviceRate(filePath);
    const params: Record<string, unknown> = { trackId, filePath: finalPath, position, gainDb };
    return this.addClipWithSourceOffset('audio.addClip', params, finalPath, sourceOffset);
  }

  /**
   * S-474: send `sourceOffsetSamples` when a head skip is asked for, converted to frames of
   * `finalPath` (the file the engine receives) and check the engine's echo. An engine older than
   * S-475 ignores the param and does not echo it: the clip then plays unoffset (the old clamp),
   * reported as `sourceOffsetSamples: 0` and logged once. With no head skip the call is unchanged.
   */
  private async addClipWithSourceOffset(
    method: 'audio.addClip' | 'audio.addClipAtSample',
    params: Record<string, unknown>,
    finalPath: string,
    sourceOffset?: ClipSourceOffset
  ): Promise<BridgeResult<string> & { sourceOffsetSamples?: number }> {
    const wanted =
      sourceOffset && Number.isFinite(sourceOffset.frames) && sourceOffset.frames > 0 &&
      Number.isFinite(sourceOffset.sampleRate) && sourceOffset.sampleRate > 0
        ? sourceOffset
        : null;
    if (!sourceOffset) return this.callMethod<string>(method, params);
    let frames = 0;
    if (wanted) {
      const { readWavSampleRate } = await import('../../main/services/audio-resample');
      const fileRate = readWavSampleRate(finalPath);
      if (fileRate && fileRate > 0) {
        frames = Math.round((wanted.frames * fileRate) / wanted.sampleRate);
      } else {
        logSourceOffsetFallbackOnce(`cannot read the sample rate of ${finalPath}`);
      }
    }
    if (frames <= 0) {
      const res = await this.callMethod<string>(method, params);
      return { ...res, sourceOffsetSamples: 0 };
    }
    const res = await this.callMethod<string>(method, { ...params, sourceOffsetSamples: frames });
    if (!res.ok) return res;
    const echo = (res.data as unknown as { sourceOffsetSamples?: unknown } | undefined)?.sourceOffsetSamples;
    if (typeof echo !== 'number' || echo <= 0) {
      logSourceOffsetFallbackOnce('the engine did not echo it: older than S-475');
      return { ...res, sourceOffsetSamples: 0 };
    }
    return { ...res, sourceOffsetSamples: echo };
  }

  /**
   * Resample a file to the engine's device sample rate when it doesn't already
   * match, and return the path to use. This is THE chokepoint that guarantees
   * every clip-add path (loops plugin, project reload, scene-load handlers)
   * hands the engine a device-rate file — `SimpleLoopPlayer` plays 1:1 against
   * the device clock with no resampling, so a mismatched file plays at the
   * wrong speed (wrong tempo + trailing silence). Fail-safe: returns the
   * original path on any error or when the device rate is unknown.
   */
  private async resampleToDeviceRate(filePath: string): Promise<string> {
    try {
      const srRes = await this.getEngineSampleRate();
      const rate =
        srRes.ok && srRes.data && typeof srRes.data.sampleRate === 'number'
          ? srRes.data.sampleRate
          : 0;
      if (rate <= 0) return filePath;
      const { ensureFileMatchesSampleRate } = await import(
        '../../main/services/audio-resample'
      );
      return await ensureFileMatchesSampleRate(filePath, rate);
    } catch {
      return filePath;
    }
  }

  /**
   * Sample-perfect variant of `addAudioClip` (Path 2 / sample-perfect
   * recording). Places the clip at exactly `samplePosition` samples
   * from the timeline origin, using the engine's sample-to-time conversion
   * end-to-end. The seconds-domain `addAudioClip` rounds through `double`
   * which is bit-exact for any sample count we'd encounter — but going
   * through this method makes the sample-domain intent explicit and
   * avoids accidental fractional-sample loss at TS-side conversions.
   *
   * Use this for any clip whose position must align with another
   * clip's sample boundary (e.g. recorder takes layered against the
   * loop they were recorded over). The caller passes the engine sample
   * rate that should be used for the conversion.
   */
  async addAudioClipAtSample(
    trackId: string,
    filePath: string,
    samplePosition: number,
    sampleRate: number,
    sourceOffset?: ClipSourceOffset
  ): Promise<BridgeResult<string> & { sourceOffsetSamples?: number }> {
    // `samplePosition` is expressed in device-rate samples (callers pass the
    // engine rate as `sampleRate`), so resampling the file to the device rate
    // keeps the position math consistent.
    const finalPath = await this.resampleToDeviceRate(filePath);
    const params: Record<string, unknown> = { trackId, filePath: finalPath, samplePosition, sampleRate };
    return this.addClipWithSourceOffset('audio.addClipAtSample', params, finalPath, sourceOffset);
  }

  // ============================================
  // Audio Device Management
  // ============================================

  /**
   * List all available audio output devices
   * @returns Array of available audio devices
   */
  async listAudioDevices(): Promise<
    BridgeResult<{ devices: Array<{ id: string; name: string; isDefault: boolean; isEnabled: boolean }> }>
  > {
    return this.callMethod<{ devices: Array<{ id: string; name: string; isDefault: boolean; isEnabled: boolean }> }>(
      'audio.listDevices'
    );
  }

  /**
   * Get the currently active audio output device
   * @returns Current device info or null if none
   */
  async getCurrentAudioDevice(): Promise<
    BridgeResult<{ id: string | null; name: string | null; isDefault?: boolean; isEnabled?: boolean }>
  > {
    return this.callMethod<{ id: string | null; name: string | null; isDefault?: boolean; isEnabled?: boolean }>(
      'audio.getCurrentDevice'
    );
  }

  /**
   * Set the audio output device by ID
   * @param deviceId - Device ID to switch to
   * @returns Success status and device info
   */
  async setAudioOutputDevice(
    deviceId: string
  ): Promise<BridgeResult<{ success: boolean; device?: { id: string; name: string }; error?: string }>> {
    return this.callMethod<{ success: boolean; device?: { id: string; name: string }; error?: string }>(
      'audio.setOutputDevice',
      { deviceId }
    );
  }

  /**
   * Get audio device capabilities (channel count, available pairs)
   * @param deviceId - Device ID to query
   * @returns Device capabilities including channel pairs
   */
  async getAudioDeviceCapabilities(
    deviceId: string
  ): Promise<BridgeResult<import('../../shared/types/audio-routing.types').AudioDeviceCapabilities>> {
    return this.callMethod<import('../../shared/types/audio-routing.types').AudioDeviceCapabilities>(
      'audio.getDeviceCapabilities',
      { deviceId }
    );
  }

  /**
   * Switch the engine's hardware output to the current macOS
   * system-default device ("follow system default"). No-op when the
   * engine is already on it (`switched: false`). Refused when a
   * virtual/dummy device is active (tests) or on non-mac platforms.
   */
  async useSystemDefaultAudioDevice(): Promise<
    BridgeResult<{ success: boolean; switched?: boolean; deviceName?: string; error?: string }>
  > {
    return this.callMethod<{ success: boolean; switched?: boolean; deviceName?: string; error?: string }>(
      'audio.useSystemDefaultDevice'
    );
  }

  /**
   * D-825: the machine's hardware output devices as the engine core lists them (`audio.listOutputDevices`, both
   * device paths): ids are CoreAudio UIDs on macOS and audio-system ids on Linux; `current` is the device played on
   * (null on the virtual device). The C++ engine answers METHOD_NOT_FOUND (feature-detect it).
   */
  async listOutputDevices(): Promise<BridgeResult<import('../bridge-interface').OutputDeviceList>> {
    return this.callMethod<import('../bridge-interface').OutputDeviceList>('audio.listOutputDevices');
  }

  /**
   * D-825: move the running engine core to the hardware output device `id` (`audio.useDevice`; the same refusals
   * and rollback as the system-default switch; `reason: "noSuchDevice"` for an id no device has). METHOD_NOT_FOUND
   * on the C++ engine.
   */
  async useOutputDevice(id: string): Promise<
    BridgeResult<{ success: boolean; switched?: boolean; deviceName?: string; error?: string; reason?: string }>
  > {
    return this.callMethod<{ success: boolean; switched?: boolean; deviceName?: string; error?: string; reason?: string }>(
      'audio.useDevice',
      { id }
    );
  }

  /**
   * Apply the audio routing configuration: open `outputDeviceId` and route
   * both decks, the loop-b player and the sample preview to `outputPair`
   * (1-based). There is one output; the engine no longer has cue/main.
   * @param config - Audio routing configuration
   * @returns Success status
   */
  async applyAudioRoutingConfig(
    config: Pick<import('../../shared/types/audio-routing.types').AudioRoutingConfig, 'outputDeviceId' | 'outputPair'>
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.applyRoutingConfig', {
      outputDeviceId: config.outputDeviceId,
      outputPair: config.outputPair,
    });
  }

  // ============================================
  // Audio Recording (SDK 2.1.0 — recorder plugin)
  // ============================================

  /**
   * Enumerate audio input devices visible to the engine. Empty list means
   * no input device is available or the OS denied microphone permission.
   */
  async listInputDevices(): Promise<
    BridgeResult<{ devices: import('../bridge-interface').AudioInputDevice[] }>
  > {
    return this.callMethod<{ devices: import('../bridge-interface').AudioInputDevice[] }>(
      'audio.listInputDevices'
    );
  }

  /**
   * Begin a recording session. Engine writes integer-PCM WAV chunks
   * (`take-<timestamp>-NNN.wav`) into `outputDir`; one chunk per call to
   * `markRecordingChunkBoundary`. Each finalized chunk fires a
   * `recording.chunkFinalized` engine event consumed via the standard
   * event listener channel.
   */
  async startRecording(
    deviceId: string,
    outputDir: string,
    opts: { channels?: number; bitDepth?: 16 | 24 | 32; sampleRate?: number } = {}
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.startRecording', {
      deviceId,
      outputDir,
      channels: opts.channels ?? 1,
      bitDepth: opts.bitDepth ?? 16,
      sampleRate: opts.sampleRate ?? 48000,
    });
  }

  /**
   * Mark the boundary between two recording chunks. The engine closes
   * the currently-open WAV writer and opens the next; the closed file
   * fires `recording.chunkFinalized` once the writer thread flushes and
   * atomically renames the .tmp file. No-op if no session is active.
   *
   * Optional `boundaryHostTimeNs` enables sample-perfect take alignment
   * (Path 2). When provided, the engine splits the chunk at the EXACT
   * recorder-sample that corresponds to `boundaryHostTimeNs` (mapped
   * via the recorder's per-block host-time → sample table). When
   * omitted, the engine falls back to the legacy "split wherever the
   * writer is" behavior — fine for monitoring but introduces ~5–50 ms
   * of jitter that ruins multi-take overdub alignment.
   *
   * The host-time should come from a `DeckLoopBoundaryEvent` whose
   * `boundaryHostTimeNs` field is non-undefined (i.e. captured by the
   * engine's audio-thread `AudioBoundaryProbe`). Pass it through
   * verbatim — the engine handles the conversion to recorder samples.
   */
  async markRecordingChunkBoundary(
    boundaryHostTimeNs?: number,
  ): Promise<BridgeResult<{ success: boolean }>> {
    const params: Record<string, unknown> = {};
    if (boundaryHostTimeNs !== undefined && boundaryHostTimeNs >= 0) {
      params.boundaryHostTimeNs = boundaryHostTimeNs;
    }
    return this.callMethod<{ success: boolean }>('audio.markRecordingChunkBoundary', params);
  }

  /**
   * Sample-perfect-recording compatibility check (Path 2 gate). The
   * recorder cannot be sample-perfect if the input and output devices
   * are on independent hardware clocks. Returns:
   *   - `{ canRecord: true, reason: "same_device_shared_clock" }` —
   *     safe to record.
   *   - `{ canRecord: false, reason: "..." }` — the recorder plugin
   *     should refuse to start a session and surface the reason in UI.
   *
   * Reasons currently returned by the engine:
   *   - `same_device_shared_clock` — input and output are the same
   *     device; recording is sample-perfect.
   *   - `different_devices_unsynced_clocks` — different devices, no
   *     hardware clock sync; recording would drift over time.
   *   - `bluetooth_unstable_clock` — BT input/output, variable
   *     latency from the BT stack means even nominally same-clock
   *     setups drift.
   *   - `input_device_not_configured` / `output_device_not_configured`
   *     — caller didn't pass a device id; nothing to check.
   */
  async canRecordWithRouting(
    inputDeviceId: string,
    outputDeviceId: string,
  ): Promise<BridgeResult<{ canRecord: boolean; reason: string }>> {
    return this.callMethod<{ canRecord: boolean; reason: string }>(
      'audio.canRecordWithRouting',
      { inputDeviceId, outputDeviceId },
    );
  }

  /**
   * Get the engine's currently-negotiated audio device sample rate.
   * Used by the recorder plugin to open its input device at the same
   * rate as the engine's output, avoiding a downstream resample step
   * that would smear the carefully-aligned take timing.
   *
   * Returns 0 if no audio device is currently open.
   *
   * @since SDK 2.4.0
   */
  async getEngineSampleRate(): Promise<BridgeResult<{ sampleRate: number }>> {
    return this.callMethod<{ sampleRate: number }>('audio.getEngineSampleRate');
  }

  /**
   * Stop the active recording session. The final chunk is closed and
   * finalized; its `recording.chunkFinalized` event fires before this
   * method's promise resolves.
   */
  async stopRecording(): Promise<
    BridgeResult<{
      finalChunkPath: string;
      chunkIndex: number;
      durationMs: number;
      sampleRate: number;
      channels: number;
      // Sample-perfect-recording metadata (Path 2). -1 sentinel from
      // the engine means "boundary marked without a host-time anchor"
      // (legacy stop-driven finalize).
      recorderSampleStart?: number;
      recorderSampleEnd?: number;
      boundaryHostTimeNs?: number;
    }>
  > {
    return this.callMethod<{
      finalChunkPath: string;
      chunkIndex: number;
      durationMs: number;
      sampleRate: number;
      channels: number;
      recorderSampleStart?: number;
      recorderSampleEnd?: number;
      boundaryHostTimeNs?: number;
    }>('audio.stopRecording');
  }

  /**
   * S-866 A1 (ADR 0010 S-866 amendment section 11): a take into the core's recording store (`store:true`, no
   * `outputDir`). The reply adds the take's `sessionId`; its chunks are `recording.chunkFinalized` events as before,
   * each file under `<recBase>/audio/<sessionId>/`. The core only (the C++ engine answers INVALID_PARAMS).
   */
  async startStoreRecording(
    deviceId: string,
    opts: { channels?: number; bitDepth?: 16 | 24 | 32; sampleRate?: number } = {}
  ): Promise<BridgeResult<{ success: boolean; sessionId: string }>> {
    return this.callMethod<{ success: boolean; sessionId: string }>('audio.startRecording', {
      deviceId,
      store: true,
      channels: opts.channels ?? 1,
      bitDepth: opts.bitDepth ?? 16,
      sampleRate: opts.sampleRate ?? 48000,
    });
  }

  /**
   * S-866 A1: one `recStore.*` call (the core's recording store, ADR 0010 S-866 amendment section 11). Never replayed
   * after a lost reply (callMethod replays only reads): an attach's fate is read back by `recStore.readIntent`.
   */
  async recStoreCall<T = Record<string, unknown>>(
    method: RecStoreMethod,
    params: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params, 0, timeoutMs);
  }

  /**
   * S-866 K4b (ADR 0010 amendment "a file-less input onset probe"): capture `captureMs` from the input with no file
   * and answer the first frame whose channel-0 magnitude exceeds `threshold` (null: none). Measures only: the caller
   * persists the offset (`setRecordingLatencyOffsetSamples`). Never replayed (callMethod replays only reads).
   */
  async probeInputOnset(
    opts: { deviceId?: string; captureMs?: number; threshold?: number } = {}
  ): Promise<
    BridgeResult<{ onsetFrames: number | null; sampleRate: number; channels: number; frames: number; peakDb: number | null }>
  > {
    const params: Record<string, unknown> = {};
    if (opts.deviceId !== undefined) params.deviceId = opts.deviceId;
    if (opts.captureMs !== undefined) params.captureMs = opts.captureMs;
    if (opts.threshold !== undefined) params.threshold = opts.threshold;
    // The probe's window plus the input's open (bounded by the core).
    const timeoutMs = (opts.captureMs ?? 250) + 15_000;
    return this.callMethod('audio.probeInputOnset', params, 0, timeoutMs);
  }

  // ============================================
  // Audio Input Device + Latency Calibration (Phase 8.2 — platform-owned)
  //
  // Mirrors the existing `audio.setOutputDevice` / `audio.getCurrentDevice`
  // pattern but for input. The engine persists the configured input
  // device id and round-trip latency offset so they survive across app
  // restarts and apply to every recording session — not just the
  // recorder plugin's.
  // ============================================

  /**
   * Persist the platform's selected audio input device. The engine uses
   * this when `audio.startRecording` is called without an explicit
   * deviceId (the recommended path post-SDK-2.2.0).
   */
  async setAudioInputDevice(deviceId: string): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.setInputDevice', { deviceId });
  }

  /**
   * Get the platform's currently-configured input device, or null when
   * none is set.
   */
  async getCurrentAudioInputDevice(): Promise<
    BridgeResult<{ deviceId: string | null; label: string | null }>
  > {
    return this.callMethod<{ deviceId: string | null; label: string | null }>(
      'audio.getCurrentInputDevice'
    );
  }

  /**
   * Persist the platform's mic-to-output round-trip latency offset (in
   * samples). Recorder plugins read this via `host.getRecordingLatencyOffsetSamples`
   * and apply it per-track via `host.setAudioOffsetSamples` so recorded
   * takes line up with the source loop.
   */
  async setRecordingLatencyOffsetSamples(
    samples: number
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.setRecordingLatencyOffset', {
      samples,
    });
  }

  /**
   * Get the platform's stored mic-to-output round-trip latency offset
   * (in samples). 0 = uncalibrated.
   */
  async getRecordingLatencyOffsetSamples(): Promise<BridgeResult<{ samples: number }>> {
    return this.callMethod<{ samples: number }>('audio.getRecordingLatencyOffset');
  }

  // ============================================
  // Phase 8.8 — input gain + level meter + auto-set
  // ============================================

  /**
   * Set the recording input gain in dB. Engine converts to a linear
   * multiplier and applies it on every audio callback before the
   * always-on -1dBFS hard limiter. Range -24 to +24 dB.
   */
  async setRecordingInputGainDb(
    db: number
  ): Promise<BridgeResult<{ success: boolean; db?: number }>> {
    return this.callMethod<{ success: boolean; db?: number }>('audio.setInputGain', { db });
  }

  /** Get the current input gain in dB. */
  async getRecordingInputGainDb(): Promise<BridgeResult<{ db: number }>> {
    return this.callMethod<{ db: number }>('audio.getInputGain');
  }

  /**
   * Snapshot of the input level for the most recent audio block.
   * Renderer polls at ~30Hz to drive a level meter without setting up
   * an event channel. Coalesced so the poll never piles up behind a busy
   * engine message thread (e.g. a plugin editor loading a preset).
   */
  async getRecordingInputLevel(): Promise<
    BridgeResult<{ peakDb: number; peakLinear: number; clipped: boolean; active: boolean }>
  > {
    return this.callCoalescedRead<{ peakDb: number; peakLinear: number; clipped: boolean; active: boolean }>(
      'audio.getInputLevel'
    );
  }

  /** Reset the latched clip indicator (e.g. after the user dismisses it). */
  async clearRecordingInputClipIndicator(): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.clearInputClipIndicator');
  }

  /**
   * Mono peak level for EVERY audio track, snapshotted in one batch.
   * Drives the per-track GUI strip meters. Coalesced (like the input meter)
   * so all panels' ~30Hz polls collapse into a single in-flight request: a
   * busy engine yields a STALE meter, never a backed-up queue. Playback
   * always wins over the GUI. Cosmetic; never gates on its result.
   */
  async getAllTrackLevels(): Promise<
    BridgeResult<{ tracks: Array<{ trackId: string; peakDb: number; clipped: boolean }> }>
  > {
    return this.callCoalescedRead<{
      tracks: Array<{ trackId: string; peakDb: number; clipped: boolean }>;
    }>('audio.getAllMeterLevels');
  }

  /**
   * Per-output-channel peak levels (dBFS) for the four routable channels.
   *
   * NOTE: this is a SYNTHESISED roll-up, not a true device-output tap — the
   * engine builds it from track meters (`MeterManager::getOutputChannelLevels`:
   * ch1/2 = max(loop-a, transition), ch3/4 = loop-b). It therefore reports on
   * the channel a deck is *logically* assigned to, regardless of the routing
   * mode's physical pair mapping. Callers wanting "everything the user hears"
   * as one stereo pair must fold both halves together — see
   * `masterMonitor:getLevels` in `ipc-handlers/master-monitor.ts`.
   *
   * Coalesced like the other meter reads: a busy engine yields a STALE meter,
   * never a backed-up queue.
   */
  async getOutputChannelLevels(): Promise<
    BridgeResult<{ channel1: number; channel2: number; channel3: number; channel4: number }>
  > {
    return this.callCoalescedRead<{
      channel1: number;
      channel2: number;
      channel3: number;
      channel4: number;
    }>('audio.getChannelLevels');
  }

  /**
   * Phase 8.9 — open the input device for level metering only (no
   * file writes). Lets the AudioRoutingPanel show a live meter BEFORE
   * the user clicks Record. Idempotent on the same device.
   */
  async startInputMonitoring(deviceId: string): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.startInputMonitoring', { deviceId });
  }

  /** Stop monitoring (no-op if a recording session is active). */
  async stopInputMonitoring(): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('audio.stopInputMonitoring');
  }
  };
}
