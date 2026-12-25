/**
 * How much later a sound comes back through the input than it was at the output: the offset a take needs. The engine plays
 * a click of its own and finds it in the input (`audio.probeInputOnset {mode: "loopback"}`, engine ADR 0010); one answer
 * alone cannot say whether it was the click or a knock on the table, so three have to agree.
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';

/** The answers may lie this far apart: longer than the way through a room varies, shorter than a player hears. */
const AGREE_SECONDS = 0.003;
const ANSWERS = 3;
const KEPT = 'The earlier value stays in use.';

export interface MeasuredWith { inputDeviceId: string; outputDeviceId: string }
export interface RecordingDelay {
  /** In frames of the engine's rate, as the offset is. */
  samples: number;
  sampleRate: number;
  uncertaintySamples: number;
  measuredWith: MeasuredWith;
}

export class DelayNotMeasuredError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) { super(message); }
}

/** The engine's refusals, by its `details.why`. */
const REFUSED: Readonly<Record<string, string>> = {
  playing: 'Stop the playback first, then measure again.',
  deviceBusy: 'The input is in use by a recording. Stop it first, then measure again.',
  noOutput: 'There is no output to play the clicks on. Choose an output device first.',
  outputNotSteady: 'The output did not run evenly just now. Try again.',
  noisyFloor: 'It is too loud around the microphone to hear the clicks. Try again when it is quieter.',
};

interface Answer { frames: number | null; rate: number; uncertainty: number; measuredWith: MeasuredWith }

function isWhole(v: unknown): v is number { return typeof v === 'number' && Number.isSafeInteger(v); }

function answerOf(data: unknown): Answer | null {
  const d = (data ?? {}) as Record<string, unknown>;
  const m = (d.measuredWith ?? {}) as Record<string, unknown>;
  // An engine that does not know the mode answers the old question: when a sound came, with no click of its own.
  if (d.mode !== 'loopback' || !isWhole(d.engineSampleRate) || d.engineSampleRate <= 0) return null;
  if (d.roundTripFrames !== null && !isWhole(d.roundTripFrames)) return null;
  if (typeof m.inputDeviceId !== 'string' || typeof m.outputDeviceId !== 'string') return null;
  return {
    frames: d.roundTripFrames,
    rate: d.engineSampleRate,
    uncertainty: isWhole(d.uncertaintyFrames) ? d.uncertaintyFrames : 0,
    measuredWith: { inputDeviceId: m.inputDeviceId, outputDeviceId: m.outputDeviceId },
  };
}

/** `click` plays one click and answers. Nothing is stored here. */
export async function measureRecordingDelay(click: () => Promise<BridgeResult<unknown>>): Promise<RecordingDelay> {
  const heard: Array<Answer & { frames: number }> = [];
  let unheard = 0;
  while (heard.length < ANSWERS) {
    const r = await click();
    if (!r.ok) {
      const why = (r.details as { why?: unknown } | undefined)?.why;
      const words = typeof why === 'string' && Object.prototype.hasOwnProperty.call(REFUSED, why) ? REFUSED[why] : undefined;
      if (r.errorCode === 'ENGINE_BUSY') throw new DelayNotMeasuredError('MEASURING', 'The delay is being measured already.', true);
      throw new DelayNotMeasuredError(r.errorCode ?? 'ENGINE_ERROR', `${words ?? `The delay was not measured: ${r.error ?? 'the engine gave no reason'}.`} ${KEPT}`, why !== 'noOutput');
    }
    const a = answerOf(r.data);
    if (!a) throw new DelayNotMeasuredError('INVALID_ENGINE_RESPONSE', `The engine did not say how long the click took. ${KEPT}`, false);
    if (a.frames === null) {
      // A wireless speaker that sleeps swallows the first click and wakes from it.
      if (++unheard > 1) {
        throw new DelayNotMeasuredError('NOT_HEARD', `The clicks were not heard. Turn the speakers up or bring the microphone closer, and check that Studio may use the microphone. ${KEPT}`, true);
      }
      continue;
    }
    heard.push({ ...a, frames: a.frames });
  }
  const [first] = heard;
  const same = heard.every((a) => a.rate === first.rate && a.measuredWith.inputDeviceId === first.measuredWith.inputDeviceId && a.measuredWith.outputDeviceId === first.measuredWith.outputDeviceId);
  if (!same) throw new DelayNotMeasuredError('DEVICE_CHANGED', `The input or the output changed meanwhile. Measure again. ${KEPT}`, true);
  const sorted = heard.map((a) => a.frames).sort((a, b) => a - b);
  if (sorted[ANSWERS - 1] - sorted[0] > AGREE_SECONDS * first.rate) {
    throw new DelayNotMeasuredError('NOT_CLEAR', `The three clicks did not agree: something else was heard. Try again when it is quieter. ${KEPT}`, true);
  }
  return {
    // Below zero only where a driver says more delay than it has; Studio keeps no such offset.
    samples: Math.max(0, sorted[1]),
    sampleRate: first.rate,
    uncertaintySamples: Math.max(...heard.map((a) => a.uncertainty)),
    measuredWith: first.measuredWith,
  };
}
