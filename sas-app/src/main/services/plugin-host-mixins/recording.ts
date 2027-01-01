import {
  PluginError,
  type AudioInputDevice,
  type PluginMetronomeState,
  type RecordingInputReady,
  type RecordingTargetInfo,
  type RecordingChunkFinalizedEvent,
  type RecordingEndedEvent,
  type UnsubscribeFn,
} from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { DomainEventBus } from '../domain-event-bus';
import { METRONOME_SETTING_KEY, MetronomeError, getMetronome as readEngineMetronome, setMetronome as writeEngineMetronome } from '../metronome';
import { onSharedEngineEvent } from '../../../audio-engine/engine-client';
import type { EngineEvent } from '../../../audio-engine/engine-client';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { offeredInputDevices } from '../input-device-requirements';
import { recordingEnded } from '../recording-cut-notice';
import { onPanelTakeStopped } from '../core-recording-store';
import { giveBackInput, openInputForTake } from '../../../audio-engine/input-use';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Audio-recording methods (SDK 2.1.0) for PluginHostImpl, extracted as a mixin
 * from plugin-host-impl.ts (god-file split W8). Routes through the engine's
 * audio.* RPCs and relays recording.chunkFinalized events. Reaches shared state
 * + helpers (getEngine, assertCapability) via the
 * protected members on PluginHostImplCore.
 */
export function RecordingMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  // -------------------------------------------------------------------------
  // Audio Recording (SDK 2.1.0)
  //
  // Routes through the engine's audio.* RPCs. The engine emits a
  // `recording.chunkFinalized` broadcast event each time a chunk WAV
  // file is finalized; we relay that through onSharedEngineEvent.
  // Plugin code receives a RecordingChunkFinalizedEvent (camelCase).
  // -------------------------------------------------------------------------

  async getAudioInputDevices(): Promise<AudioInputDevice[]> {
    this.assertCapability('audioCapture');
    const engine = await this.getEngine();
    const result = await engine.listInputDevices();
    if (!result.ok || !result.data) {
      throw new PluginError(
        'AUDIO_CAPTURE_DENIED',
        result.error ?? 'Engine refused listInputDevices'
      );
    }
    return offeredInputDevices(result.data.devices);
  }

  async getRecordingTargetInfo(): Promise<RecordingTargetInfo> {
    this.assertCapability('audioCapture');

    const { isTransitionRenderInProgress } = await import('../transition-render-lock');
    const isRenderLocked = isTransitionRenderInProgress();

    const sceneId = this.activeSceneId ?? null;

    // Best-effort: read BPM and bars from the active scene; fall back to
    // 120/null when there's no scene. The engine's actual device sample
    // rate isn't exposed yet — default to 48k which matches the recorder
    // default. The recorder is robust to mismatches via the WAV header.
    let bpm = 120;
    let bars: number | null = null;
    let timeSignature: string | undefined;
    if (sceneId) {
      try {
        const ctx = await this.getMusicalContext();
        if (typeof ctx.bpm === 'number') bpm = ctx.bpm;
        if (typeof ctx.bars === 'number') bars = ctx.bars;
        // Scene meter (SDK 2.50.0) — `bars` counts bars OF this signature.
        if (typeof ctx.timeSignature === 'string') timeSignature = ctx.timeSignature;
      } catch {
        // Falls through with defaults.
      }
    }

    // Path 2 / sample-perfect-recording compatibility check. The
    // engine's `audio.canRecordWithRouting` predicate decides whether
    // input + output share a hardware clock — required for sample-
    // perfect take alignment. Plugin should refuse to record (with a
    // helpful error) when this returns false.
    let canRecordSamplePerfect: boolean | undefined;
    let recordingCompatibilityReason: string | undefined;
    try {
      const engine = await this.getEngine();
      const inputResult = await engine.getCurrentAudioInputDevice();
      const outputResult = await engine.getCurrentAudioDevice();
      const inputDeviceId = inputResult.ok ? (inputResult.data?.deviceId ?? '') : '';
      const outputDeviceId = outputResult.ok ? (outputResult.data?.id ?? '') : '';
      const compat = await engine.canRecordWithRouting(inputDeviceId, outputDeviceId);
      if (compat.ok && compat.data) {
        canRecordSamplePerfect = compat.data.canRecord;
        recordingCompatibilityReason = compat.data.reason;
      }
    } catch (err) {
      console.warn(`[PluginHost:${this.pluginId}] canRecordWithRouting probe failed:`, err);
      // Leave undefined — plugin should treat undefined as "unknown,
      // allow with caveat" rather than as a hard refuse.
    }

    // Read the engine's actual negotiated sample rate. Path 2 / sample-
    // perfect requires the recorder to open at the same rate so the
    // recorded WAV doesn't need a downstream resample (which smears
    // sub-sample timing). Falls back to 48000 only if the probe fails.
    let engineSampleRate = 48000;
    try {
      const engine = await this.getEngine();
      const srResult = await engine.getEngineSampleRate();
      if (srResult.ok && srResult.data && srResult.data.sampleRate > 0) {
        engineSampleRate = srResult.data.sampleRate;
      }
    } catch (err) {
      console.warn(`[PluginHost:${this.pluginId}] getEngineSampleRate probe failed:`, err);
    }

    return {
      engineSampleRate,
      sceneId,
      isRenderLocked,
      bpm,
      bars,
      timeSignature,
      canRecordSamplePerfect,
      recordingCompatibilityReason,
    };
  }

  async prepareTrackRecording(deviceId?: string): Promise<RecordingInputReady> {
    this.assertCapability('audioCapture');
    return openInputForTake(deviceId ?? '', async () => (await this.getRecordingInputLevel()).active);
  }

  async startTrackRecording(deviceId?: string): Promise<void> {
    this.assertCapability('audioCapture');
    // Meter gate (SDK 2.50.0): recorded takes are cut to the scene's loop
    // grid — refuse in scenes the plugin's manifest doesn't declare.
    await this.assertSceneMeterSupported();

    const { isTransitionRenderInProgress, yieldBackgroundRender, describeActiveRender, getActiveRenderKind } = await import('../transition-render-lock');
    await yieldBackgroundRender(); // S-115: background work (arrangement prep) steps aside for the user
    if (isTransitionRenderInProgress()) {
      throw new PluginError(
        'ENGINE_ERROR',
        `${describeActiveRender(getActiveRenderKind())} — recording can start once it finishes`
      );
    }

    const engine = await this.getEngine();
    const outputDir = this.getDataDirectory();
    // SDK 2.2.0: when no deviceId is provided, the engine reads its
    // platform-configured input from `audio.setInputDevice`. Pass empty
    // string to signal "use platform default".
    const resolvedDeviceId = deviceId ?? '';

    // Path 2 / sample-perfect: open the recorder at the SAME sample
    // rate as the engine's output so the resulting WAV doesn't need a
    // downstream resample. Resampling introduces sub-sample timing
    // errors via the sinc filter group delay, which would defeat the
    // host-time-accurate boundary marking.
    let recorderSampleRate = 48000;
    try {
      const srResult = await engine.getEngineSampleRate();
      if (srResult.ok && srResult.data && srResult.data.sampleRate > 0) {
        recorderSampleRate = srResult.data.sampleRate;
      }
    } catch (err) {
      console.warn(`[PluginHost:${this.pluginId}] startTrackRecording: sample-rate probe failed, defaulting to 48000:`, err);
    }

    const result = await engine.startRecording(resolvedDeviceId, outputDir, {
      channels: 1,
      bitDepth: 16,
      sampleRate: recorderSampleRate,
    });
    if (!result.ok) {
      throw new PluginError(
        'AUDIO_CAPTURE_DENIED',
        result.error ?? 'Engine refused startRecording'
      );
    }
  }

  async markRecordingChunkBoundary(boundaryHostTimeNs?: number): Promise<void> {
    this.assertCapability('audioCapture');
    const engine = await this.getEngine();
    const result = await engine.markRecordingChunkBoundary(boundaryHostTimeNs);
    if (!result.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        result.error ?? 'Engine refused markRecordingChunkBoundary'
      );
    }
  }

  async stopTrackRecording(): Promise<{ finalChunkPath: string; durationMs: number }> {
    this.assertCapability('audioCapture');
    if (giveBackInput()) return { finalChunkPath: '', durationMs: 0 };
    const engine = await this.getEngine();
    const result = await engine.stopRecording();
    if (!result.ok || !result.data) {
      throw new PluginError(
        'ENGINE_ERROR',
        result.error ?? 'Engine refused stopRecording'
      );
    }
    return {
      finalChunkPath: result.data.finalChunkPath,
      durationMs: result.data.durationMs,
    };
  }

  onRecordingChunkFinalized(
    listener: (event: RecordingChunkFinalizedEvent) => void
  ): UnsubscribeFn {
    // Capability check intentionally NOT enforced at subscribe time —
    // mirrors onTransportEvent / onDeckBoundary, which never throw. The
    // event won't fire unless a session was started, which IS gated.
    const unsub = onSharedEngineEvent((event: EngineEvent): void => {
      if (event.eventName !== 'recording.chunkFinalized') return;
      const p = event.params;
      const finalized: RecordingChunkFinalizedEvent = {
        filePath: typeof p.filePath === 'string' ? p.filePath : '',
        chunkIndex: typeof p.chunkIndex === 'number' ? p.chunkIndex : 0,
        durationMs: typeof p.durationMs === 'number' ? p.durationMs : 0,
        sampleRate: typeof p.sampleRate === 'number' ? p.sampleRate : 0,
        channels: typeof p.channels === 'number' ? p.channels : 1,
      };
      // S-474: the sample-perfect fields reach the plugin as the engine sent them (they were
      // dropped). -1 = "no host-time anchor" (SDK 2.4.0 doc); the recorder handles it.
      for (const k of ['recorderSampleStart', 'recorderSampleEnd', 'boundaryHostTimeNs', 'deckPositionFrames'] as const) {
        const v = p[k];
        if (typeof v === 'number' && Number.isFinite(v)) finalized[k] = v;
      }
      const began = p.deckStart as { chunkFrame?: unknown; deckPositionFrames?: unknown } | null | undefined;
      if (Number.isInteger(began?.chunkFrame) && Number.isInteger(began?.deckPositionFrames)) {
        finalized.deckStart = { chunkFrame: began!.chunkFrame as number, deckPositionFrames: began!.deckPositionFrames as number };
      }
      try {
        listener(finalized);
      } catch (err) {
        console.error(
          `[PluginHost:${this.pluginId}] onRecordingChunkFinalized listener threw:`,
          err
        );
      }
    });
    return unsub;
  }

  /**
   * The recording ended and the panel did not ask for it: by itself (said by its last file, or by the engine's notice
   * when there is no file), or stopped from the menu, a closed window or a tool. A panel that did ask hears it too; its
   * session is already ending then.
   */
  onRecordingEnded(listener: (event: RecordingEndedEvent) => void): UnsubscribeFn {
    const tell = (ended: RecordingEndedEvent): void => {
      try {
        listener(ended);
      } catch (err) {
        console.error(`[PluginHost:${this.pluginId}] onRecordingEnded listener threw:`, err);
      }
    };
    const offEngine = onSharedEngineEvent((event: EngineEvent): void => {
      const ended = recordingEnded(event);
      if (ended) tell(ended);
    });
    const offStopped = onPanelTakeStopped((panel) => {
      if (panel === this.pluginId) tell({ reason: 'stopped', empty: false });
    });
    const unsub = (): void => { offEngine(); offStopped(); };
    return unsub;
  }

  // SDK 2.2.0 — read-only platform accessors. NOT capability-gated:
  // discovering the platform config is informational and shouldn't
  // require declaring `audioCapture`.

  async getCurrentInputDevice(): Promise<AudioInputDevice | null> {
    const engine = await this.getEngine();
    const result = await engine.getCurrentAudioInputDevice();
    if (!result.ok || !result.data || !result.data.deviceId) {
      return null;
    }
    return {
      deviceId: result.data.deviceId,
      label: result.data.label ?? result.data.deviceId,
      isDefault: false,
      channelCount: 0,
    };
  }

  /**
   * Main-side stub for PluginHost.onInputDeviceChange. Plugins run in the
   * renderer, so they receive this through `renderer-plugin-host.ts`,
   * which bridges directly to `audioDevice:input-changed` over IPC. The
   * main-process host never has plugin UI consumers, so this returns a
   * no-op unsubscribe to satisfy the interface contract.
   */
  onInputDeviceChange(_listener: () => void): UnsubscribeFn {
    return (): void => { /* no-op — main-side has no UI subscribers */ };
  }

  async getRecordingLatencyOffsetSamples(): Promise<number> {
    const engine = await this.getEngine();
    const result = await engine.getRecordingLatencyOffsetSamples();
    if (!result.ok || !result.data) return 0;
    const samples = result.data.samples;
    return typeof samples === 'number' && Number.isFinite(samples) ? samples : 0;
  }

  // SDK 2.3.0 — input level + clip indicator (Phase 8.10).
  async getRecordingInputLevel(): Promise<{
    peakDb: number;
    peakLinear: number;
    clipped: boolean;
    active: boolean;
  }> {
    const engine = await this.getEngine();
    const result = await engine.getRecordingInputLevel();
    if (!result.ok || !result.data) {
      return { peakDb: -120, peakLinear: 0, clipped: false, active: false };
    }
    return result.data;
  }

  async clearRecordingInputClipIndicator(): Promise<void> {
    const engine = await this.getEngine();
    await engine.clearRecordingInputClipIndicator();
  }

  async getMetronome(): Promise<PluginMetronomeState> {
    try {
      return await readEngineMetronome();
    } catch (err) {
      throw new PluginError('ENGINE_ERROR', err instanceof Error ? err.message : String(err));
    }
  }

  async setMetronome(enabled: boolean): Promise<PluginMetronomeState> {
    try {
      const state = await writeEngineMetronome(enabled);
      DomainEventBus.getInstance().emit(makeDomainEvent('settings:changed', { key: METRONOME_SETTING_KEY }));
      return state;
    } catch (err) {
      if (err instanceof MetronomeError) {
        const code = err.code === 'INVALID_PARAMS'
          ? 'VALIDATION_ERROR'
          : err.code === 'METRONOME_UNAVAILABLE'
            ? 'NOT_IMPLEMENTED'
            : 'ENGINE_ERROR';
        throw new PluginError(code, err.message);
      }
      throw new PluginError('ENGINE_ERROR', err instanceof Error ? err.message : String(err));
    }
  }

  onMetronomeChange(_listener: () => void): UnsubscribeFn {
    return (): void => { /* no-op — main-side has no UI subscribers */ };
  }
  };
}
