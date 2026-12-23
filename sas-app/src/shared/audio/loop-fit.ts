/**
 * Fits an imported loop to a scene's bars and tempo, on bytes in memory: the decisions and the cuts of the desktop's
 * `sample-bars-fit-service.ts` for a user's own file, without its library, its cache and its scratch files. The test
 * `loop-fit-parity.test.ts` runs both over the same loops and compares the bytes.
 */
import { parseLabeledBpm } from './loop-bpm-label';
import { decideLoopTempo, musicalLengthSec, planLoopLength } from './loop-length-plan';
import {
  MAX_STRETCH_RATE, MIN_STRETCH_RATE, MUSICAL_BARS, planContentStretch, planPaddedLoop, type ContentStretchPlan,
} from './loop-stretch-plan';
import {
  DURATION_EQUALITY_TOLERANCE_SEC, measureContent, parseWavHeader, silenceSnap, tileWav, windowWav, type ContentMeasurement,
} from './loop-wav';

/** Fade at a trim or chop point, so the loop's wrap does not click. */
export const TRIM_FADE_SEC = 0.005;

export interface LoopToFit {
  wav: Uint8Array;
  filename: string;
  /** The tempo kept at import: the filename's label, else the analysis. */
  bpm: number | null;
}

export interface LoopFit {
  /** The fitted WAV, or null when the loop is placed as it is. */
  wav: Uint8Array | null;
  /** Set when the tempo could not be confirmed, so the loop is placed unfitted. */
  warning?: string;
}

/** A WAV at `speed` times its tempo, pitch kept, as 32-bit float at the same sample rate. */
export type StretchWav = (wav: Uint8Array, speed: number) => Promise<Uint8Array>;

const secondsOf = (wav: Uint8Array): number => {
  const fmt = parseWavHeader(wav);
  return fmt.byteRate > 0 ? fmt.dataSize / fmt.byteRate : 0;
};
const window = (wav: Uint8Array, from: number, to: number, options?: Parameters<typeof windowWav>[4]): Uint8Array =>
  windowWav(wav, parseWavHeader(wav), from, to, options);

export async function fitLoop(loop: LoopToFit, target: { bpm: number; bars: number }, stretch: StretchWav): Promise<LoopFit> {
  const { wav, filename } = loop;
  const targetSec = (target.bars * 240) / target.bpm;
  const atTempo = async (sourceBpm: number): Promise<Uint8Array> =>
    Math.abs(sourceBpm - target.bpm) < 1e-6 ? wav : stretch(wav, target.bpm / sourceBpm);
  /** A clean clip of `seconds` becomes exactly the scene's length: as it is, cut, or repeated. */
  const toScene = (clip: Uint8Array, seconds: number): Uint8Array => {
    const over = seconds - targetSec;
    if (Math.abs(over) <= DURATION_EQUALITY_TOLERANCE_SEC) return clip;
    return over > 0 ? window(clip, 0, targetSec) : tileWav(clip, parseWavHeader(clip), targetSec);
  };

  const fileSec = secondsOf(wav);
  const measured: ContentMeasurement | null = measureContent(wav);

  // A certain tempo, then bars counted from the file's first frame.
  if (fileSec > 0) {
    const contentEndSec = measured?.contentEndSec;
    const tempo = decideLoopTempo({ originalPath: filename, mirBpm: loop.bpm, fileSec, contentEndSec, targetBpm: target.bpm });
    if (tempo.bpm == null) {
      return {
        wav: null,
        warning: `Couldn't confirm the tempo of ${filename} (${tempo.reason}). ` +
          'Added unfitted — add "_<bpm>bpm" to the filename to fit it.',
      };
    }
    const plan = planLoopLength(musicalLengthSec(fileSec, contentEndSec, tempo.bpm), tempo.bpm);
    if (plan) {
      try {
        const loopSec = (plan.loopBars * 240) / target.bpm;
        const cut = plan.action === 'trim' || plan.action === 'chop';
        return { wav: toScene(window(await atTempo(tempo.bpm), 0, loopSec, {
          padToEnd: true, ...(cut ? { fadeOutSec: TRIM_FADE_SEC } : {}),
        }), loopSec) };
      } catch (error) {
        console.warn('[LoopFit] framed fit failed, using the measured content:', error);
      }
    }
  }

  // The measured content, stretched so it fills whole bars.
  const labelled = parseLabeledBpm(filename) ?? (loop.bpm != null && loop.bpm > 0 ? loop.bpm : null);
  try {
    const span = measured ? (measured.grooveSpanSec > 0 ? measured.grooveSpanSec : measured.contentSpanSec) : 0;
    const countBpm = labelled ?? loop.bpm;
    let plan: ContentStretchPlan | null = countBpm != null && span > 0 ? planContentStretch(span, countBpm, target.bpm) : null;
    if (plan && labelled != null) {
      const rate = target.bpm / labelled;
      if (rate >= MIN_STRETCH_RATE && rate <= MAX_STRETCH_RATE) {
        plan = { ...plan, effectiveSourceBpm: labelled, rate, octaveFolded: false };
      }
    }
    if (plan && !MUSICAL_BARS.includes(plan.impliedBars)) plan = null;
    if (!plan && measured && countBpm != null && measured.contentSpanSec > 0) {
      plan = planPaddedLoop(measured.contentSpanSec, countBpm, target.bpm);
    }
    if (plan) {
      const seconds = (plan.impliedBars * 240) / target.bpm;
      const working = await atTempo(plan.effectiveSourceBpm);
      const start = measureContent(working)?.contentStartSec ?? 0;
      return { wav: toScene(window(working, start, start + seconds, { padToEnd: true }), seconds) };
    }
  } catch (error) {
    console.warn('[LoopFit] content fit failed, using the tempo alone:', error);
  }

  // The tempo alone: stretch, drop a silent tail that ends on a bar, then cut or repeat.
  const sourceBpm = labelled ?? loop.bpm;
  if (sourceBpm == null) throw Error('Original sample has no BPM metadata — cannot fit to bars without a tempo reference');
  const working = await atTempo(sourceBpm);
  const seconds = secondsOf(working);
  const { trimToSec } = silenceSnap(working, seconds, 240 / target.bpm);
  const clip = trimToSec == null ? working : window(working, 0, trimToSec);
  const fitted = toScene(clip, trimToSec ?? seconds);
  return { wav: fitted === wav ? null : fitted };
}
