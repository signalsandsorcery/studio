/**
 * Input calibration service — auto input-gain probe + mic round-trip
 * latency probe.
 *
 * Extracted VERBATIM from the inline bodies of the
 * `audioDevice:autoSetInputGain` and `audioRouting:probeMicLatency` IPC
 * handlers (src/main/ipc-handlers/audio-device.ts) so the Phase 4 agent
 * tools (`input_set_gain`, `input_set_latency --probe`) and the UI share
 * ONE implementation. The handlers now delegate here; behavior on the UI
 * path is unchanged — including the prevGainDb restore on every failure
 * path of the gain probe.
 *
 * Both probes listen to the configured input device (microphone): the gain
 * probe through level reads (S-866 A1), the latency probe through the
 * engine's onset probe (S-866 K4b); neither records a file. The
 * agent surface gates that: `input_set_gain` is `irreversible: true`
 * (registry approval flow) and `input_set_latency`'s probe mode calls
 * `requireConsent()` before invoking `probeMicLatency`.
 *
 * The electron-store singleton is lazily imported from '../config-store' at call
 * time (same instance the handlers used directly; precedent:
 * project-switch-service.ts) so this module stays load-order-safe and
 * Jest-mockable.
 */

import { markRecordingOffset } from './recording-offset-mark';
import { getSharedEngine } from '../../audio-engine/engine-client';

export interface AutoCalibrateInputGainOptions {
  /** Probe capture window in ms. Default 1500. */
  captureMs?: number;
  /** Target peak in dBFS the chosen gain should land at. Default -6. */
  targetDb?: number;
  /** Peaks below this dBFS count as "silent input" (no adjustment). Default -50. */
  noiseFloorDb?: number;
}

export interface AutoCalibrateInputGainResult {
  /** The input gain (dB) in effect after the probe. */
  db: number;
  /** Absolute peak measured during the probe, in dBFS. */
  measuredPeakDb?: number;
  /** True when the probe chose and applied a new gain. */
  adjusted: boolean;
  /** Present when adjusted=false for a non-error reason (e.g. 'silent input'). */
  reason?: string;
  /** Present when the probe failed; the previous gain has been restored. */
  error?: string;
}

/** S-866 A1: how often the gain probe reads the input's level (the core's level is the peak of the last 50 ms). */
export const GAIN_PROBE_POLL_MS = 25;

/**
 * Auto-set the input gain from a short level probe (~1.5s by default): the input's peak at unity gain, read from the
 * engine's input level (no recording, no file; S-866 A1, ADR 0010 S-866 amendment section 14: calibration stops
 * recording through `outputDir`), then a new gain such that the peak lands at the configured target dBFS (default
 * -6dBFS). The result is persisted via the same path as setInputGain.
 *
 * The input is opened for the probe as monitoring opens it, and closed again only if the probe opened it. A probe
 * during a store take is refused (the take would hear the gain change).
 *
 * If the input is silent (peak below the noise floor), the probe
 * leaves the gain alone and returns the current value with a flag.
 */
export async function autoCalibrateInputGain(
  opts: AutoCalibrateInputGainOptions = {}
): Promise<AutoCalibrateInputGainResult> {
  const captureMs = opts.captureMs ?? 1500;
  const targetDb = opts.targetDb ?? -6;
  const noiseFloorDb = opts.noiseFloorDb ?? -50;
  // S-472: what the catch must put back. A throw after the probe reset the gain to 0 dB used to return db:0 and leave
  // the input at unity, not at the user's gain.
  let restoreGainDb: number | null = null;
  let openedInput = false;
  try {
    const { liveStoreSession } = await import('./core-recording-store');
    if (liveStoreSession() !== null) {
      return { db: 0, error: 'a recording is in progress: stop it before setting the input gain', adjusted: false };
    }
    const engine = await getSharedEngine();

    // Reset gain to unity for the probe so we measure the raw mic
    // level. We'll restore + adjust after.
    const prevGain = await engine.getRecordingInputGainDb();
    const prevGainDb = prevGain.ok && prevGain.data ? prevGain.data.db : 0;
    restoreGainDb = prevGainDb;
    await engine.setRecordingInputGainDb(0);

    const before = await engine.getRecordingInputLevel();
    if (!(before.ok && before.data?.active === true)) {
      const opened = await engine.startInputMonitoring('');
      if (!opened.ok) {
        await engine.setRecordingInputGainDb(prevGainDb);
        restoreGainDb = null;
        return { db: prevGainDb, error: opened.error ?? 'startInputMonitoring failed', adjusted: false };
      }
      openedInput = true;
    }

    // The peak over the window: the max of the level reads (each the peak of the input's last 50 ms).
    let peak = 0;
    let reads = 0;
    const end = Date.now() + captureMs;
    do {
      await new Promise<void>((resolve) => setTimeout(resolve, GAIN_PROBE_POLL_MS));
      const level = await engine.getRecordingInputLevel();
      if (level.ok && level.data && level.data.active) {
        reads++;
        if (level.data.peakLinear > peak) peak = level.data.peakLinear;
      }
    } while (Date.now() < end);

    if (openedInput) {
      openedInput = false;
      const closed = await engine.stopInputMonitoring();
      if (!closed.ok) {
        // The input the probe opened is still open: put the gain back and say so, never leave it silently.
        const why = `the input the probe opened could not be closed: ${closed.error ?? 'stopInputMonitoring failed'}`;
        const restored = await engine.setRecordingInputGainDb(prevGainDb);
        restoreGainDb = null;
        if (!restored.ok) return { db: 0, error: `${why} (the previous gain of ${prevGainDb} dB could not be restored)`, adjusted: false };
        return { db: prevGainDb, error: why, adjusted: false };
      }
    }
    if (reads === 0) {
      await engine.setRecordingInputGainDb(prevGainDb);
      restoreGainDb = null;
      return { db: prevGainDb, error: 'the input level could not be read', adjusted: false };
    }
    const peakDb = peak > 1e-6 ? 20 * Math.log10(peak) : -120;

    // If the input is silent, keep the previous gain and return.
    if (peakDb < noiseFloorDb) {
      await engine.setRecordingInputGainDb(prevGainDb);
      restoreGainDb = null;
      return {
        db: prevGainDb,
        measuredPeakDb: peakDb,
        adjusted: false,
        reason: 'silent input',
      };
    }

    // Choose gain so the measured peak lands at targetDb.
    // newGainDb = targetDb - peakDb. Clamp to the slider range.
    let newGainDb = targetDb - peakDb;
    if (newGainDb < -24) newGainDb = -24;
    if (newGainDb > 24) newGainDb = 24;
    // Round to one decimal for cleaner UX.
    newGainDb = Math.round(newGainDb * 10) / 10;

    await engine.setRecordingInputGainDb(newGainDb);
    restoreGainDb = null;
    const { store } = await import('../config-store');
    store.set('audioDevice.recordingInputGainDb', newGainDb);
    return {
      db: newGainDb,
      measuredPeakDb: peakDb,
      adjusted: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (openedInput) {
      try {
        const engine = await getSharedEngine();
        const closed = await engine.stopInputMonitoring();
        if (!closed.ok) console.error('[InputCalibration] gain probe failed; closing the input it opened failed:', closed.error);
      } catch (closeErr) {
        console.error('[InputCalibration] gain probe failed; closing the input it opened threw:', closeErr);
      }
    }
    if (restoreGainDb !== null) {
      const prevGainDb = restoreGainDb;
      try {
        const engine = await getSharedEngine();
        const restored = await engine.setRecordingInputGainDb(prevGainDb);
        if (restored.ok) return { db: prevGainDb, error: message, adjusted: false };
        console.error(`[InputCalibration] gain probe failed (${message}); restoring ${prevGainDb} dB failed:`, restored.error);
      } catch (restoreErr) {
        console.error(`[InputCalibration] gain probe failed (${message}); restoring ${prevGainDb} dB threw:`, restoreErr);
      }
      // The restore did not land: the probe's 0 dB is what is in effect.
      return { db: 0, error: `${message} (the previous gain of ${prevGainDb} dB could not be restored)`, adjusted: false };
    }
    return { db: 0, error: message, adjusted: false };
  }
}

export interface ProbeMicLatencyOptions {
  /** Probe capture window in ms. Default 250. */
  captureMs?: number;
  /** Absolute-amplitude onset threshold (linear 0..1). Default 0.02. */
  threshold?: number;
}

export interface ProbeMicLatencyResult {
  /** Measured (and persisted) round-trip latency offset in samples. */
  samples: number;
  sampleRate?: number;
  channels?: number;
  /** Present when the probe failed; nothing was persisted. */
  error?: string;
}

/**
 * Probe mic-to-output round-trip latency.
 *
 * S-866 K4b: the engine captures a short window from the configured input with no file (`audio.probeInputOnset`)
 * and answers the first frame whose channel-0 magnitude exceeds the threshold: the onset relative to the probe's
 * start, which we treat as the round-trip latency offset. The offset is then persisted via the same path
 * as audioDevice:setRecordingLatencyOffset (engine + electron-store). Nothing is recorded or written to disk.
 */
export async function probeMicLatency(
  opts: ProbeMicLatencyOptions = {}
): Promise<ProbeMicLatencyResult> {
  const captureMs = opts.captureMs ?? 250;
  const threshold = opts.threshold ?? 0.02;
  try {
    const engine = await getSharedEngine();
    const r = await engine.probeInputOnset({ captureMs, threshold });
    if (!r.ok || !r.data) {
      return { samples: 0, error: r.error ?? 'probeInputOnset failed' };
    }
    const onset = r.data.onsetFrames;
    if (onset !== null && (typeof onset !== 'number' || !Number.isSafeInteger(onset) || onset < 0)) {
      return { samples: 0, error: 'the engine answered the probe with an invalid onset' };
    }

    // Persist via the same path the explicit setter uses, so engine
    // + electron-store both update.
    // Nothing heard is no measurement: what was set before stays.
    if (onset === null) return { samples: 0, error: 'No sound was heard, so the latency was not measured. The earlier value was kept.' };
    const offsetSamples = onset;
    await engine.setRecordingLatencyOffsetSamples(offsetSamples);
    const { store } = await import('../config-store');
    store.set('audioDevice.recordingLatencyOffsetSamples', offsetSamples);
    await markRecordingOffset();

    return {
      samples: offsetSamples,
      sampleRate: r.data.sampleRate,
      channels: r.data.channels,
    };
  } catch (error) {
    return {
      samples: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
