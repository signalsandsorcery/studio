import type { BridgeResult, TransportState } from '../bridge-interface';
import type { EngineClientCore } from '../engine-client-core';
import { retryWhileEngineBusy, STOP_RETRY } from '../engine-busy';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Transport-control methods (transport.* RPCs) for EngineClient, extracted as
 * a mixin from engine-client.ts (god-file split W8). Composed onto
 * EngineClientCore; methods reach the transport via the protected callMethod.
 */
export function TransportMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {

  async transportPlay(): Promise<BridgeResult<void>> {
    return this.callMethod<void>('transport.play');
  }

  async transportStop(): Promise<BridgeResult<void>> {
    // S-130: a Stop is never refused — retried through an engine stall until it lands.
    return retryWhileEngineBusy(() => this.callMethod<void>('transport.stop'), STOP_RETRY);
  }

  async transportGetPosition(): Promise<BridgeResult<number>> {
    return this.callMethod<number>('transport.getPosition');
  }

  async transportSetPosition(seconds: number): Promise<BridgeResult<void>> {
    return this.callMethod<void>('transport.setPosition', { seconds });
  }

  async transportGetBPM(): Promise<BridgeResult<number>> {
    return this.callMethod<number>('transport.getBPM');
  }

  async transportSetBPM(bpm: number): Promise<BridgeResult<void>> {
    // Validate BPM range
    if (bpm < 20 || bpm > 960) {
      return {
        ok: false,
        error: `BPM must be between 20 and 960 (got ${bpm})`,
      };
    }

    return this.callMethod<void>('transport.setBPM', { bpm });
  }

  /**
   * Set the Edit's global time signature (writes tempoSequence's TimeSigSetting).
   * Both values are wire-optional on the engine side (default 4), but this
   * wrapper always sends them explicitly — callers use it to STATE a meter.
   * The engine no-ops when the value is unchanged, so pushing 4/4 on a 4/4
   * Edit never touches the value tree (dark-ship safe).
   *
   * May fail with error code `METER_DEN_CHANGE_WHILE_PLAYING`: the engine
   * refuses a DENOMINATOR change while the Edit transport (or an in-Edit
   * deck) is playing, because Edit beats are denominator units and a den
   * flip would re-project every beat-positioned item mid-flight.
   */
  async transportSetTimeSignature(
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
      'transport.setTimeSignature',
      { timeSigNumerator: numerator, timeSigDenominator: denominator }
    );
  }

  async transportGetState(): Promise<BridgeResult<TransportState>> {
    return this.callMethod<TransportState>('transport.getState');
  }

  /**
   * The engine's click (#683 item 13): on or off, as the engine has it. An engine without the click answers
   * `METHOD_NOT_FOUND`; the caller says so (services/metronome.ts), nothing clicks anywhere else.
   */
  async transportGetMetronome(): Promise<BridgeResult<{ enabled: boolean }>> {
    return this.callMethod<{ enabled: boolean }>('transport.getMetronome');
  }

  /** Switch the engine's click; the reply is the engine's own state after the switch. */
  async transportSetMetronome(enabled: boolean): Promise<BridgeResult<{ enabled: boolean }>> {
    return this.callMethod<{ enabled: boolean }>('transport.setMetronome', { enabled });
  }

  /**
   * Coalesced transport-state read for the renderer's continuous status poll
   * (progress bar / playhead). Identical data to transportGetState() but, when
   * a probe is already in flight, returns the last value immediately instead of
   * enqueuing another request — so the always-on poll can't pile up behind a
   * busy engine message thread (e.g. a plugin editor loading a preset).
   *
   * Use this for DISPLAY polling only. Control-flow callers (play-confirmation
   * loop, PlaybackWatchdog) must keep using transportGetState() for guaranteed
   * fresh reads.
   */
  async transportGetStatePolled(): Promise<BridgeResult<TransportState>> {
    return this.callCoalescedRead<TransportState>('transport.getState');
  }

  /**
   * Live coalesced transport-state read for the renderer's status poll. Same
   * data and same coalescing as transportGetStatePolled(), but routed to
   * `transport.getStateLive`, which the engine's IPC reader thread answers
   * directly from a lock-free snapshot + the audio-thread playhead. The result:
   * while a plugin editor wedges the message thread, the polled position keeps
   * MOVING instead of freezing at the last value (Tier 1 only made it
   * non-blocking). DISPLAY polling only — control-flow callers must use
   * transportGetState().
   */
  async transportGetStateLive(): Promise<BridgeResult<TransportState>> {
    return this.callCoalescedRead<TransportState>('transport.getStateLive');
  }

  /**
   * Set the loop range for playback.
   * @param startSeconds - Start of loop region in seconds
   * @param endSeconds - End of loop region in seconds
   */
  async transportSetLoopRange(startSeconds: number, endSeconds: number): Promise<BridgeResult<void>> {
    return this.callMethod<void>('transport.setLoopRange', { startSeconds, endSeconds });
  }

  /**
   * Prepare the audio graph for playback without starting.
   * Pre-warms plugins and allocates buffers so play() is instant.
   * @returns Result with graphReady status
   */
  async transportPrepare(): Promise<BridgeResult<{ graphReady: boolean }>> {
    return this.callMethod<{ graphReady: boolean }>('transport.prepare');
  }

  /**
   * Check if the audio graph is allocated and ready for instant playback.
   * @returns Result with graphReady status
   */
  async transportIsGraphReady(): Promise<BridgeResult<{ graphReady: boolean }>> {
    return this.callMethod<{ graphReady: boolean }>('transport.isGraphReady');
  }

  /**
   * Test audio output by loading a ToneGenerator plugin and starting playback.
   * This is useful for verifying audio output works without MIDI or external plugins.
   * @param frequency - Frequency in Hz (default: 440)
   * @param level - Output level 0.0-1.0 (default: 0.5)
   * @returns Result object with success status and details
   */
  async testTone(
    frequency: number = 440,
    level: number = 0.5
  ): Promise<{
    success: boolean;
    trackId?: string;
    frequency?: number;
    level?: number;
    message?: string;
    error?: string;
    /** S-333: the engine's refusal code (RENDER_IN_PROGRESS while a scene render runs, ENGINE_BUSY_*). */
    errorCode?: string;
  }> {
    try {
      // Ensure connected
      if (!this.connected) {
        await this.connect();
      }

      const result = await this.callMethod<{
        success: boolean;
        trackId: string;
        frequency: number;
        level: number;
        message: string;
      }>('audio.testTone', { frequency, level });

      if (result.ok && result.data) {
        return {
          success: true,
          trackId: result.data.trackId,
          frequency: result.data.frequency,
          level: result.data.level,
          message: result.data.message,
        };
      } else {
        return {
          success: false,
          error: result.error || 'Failed to start test tone',
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  };
}
