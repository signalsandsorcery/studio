/** Waveform peaks of one loop pass: min / max per bucket, channels merged, in [-1, 1], at several resolutions. */

/** Frames per peak, finest first. */
export const PEAK_LEVELS: readonly number[] = [16, 64, 256, 1024, 4096];

export interface PeakLevelData {
  samplesPerPeak: number;
  min: Float32Array;
  max: Float32Array;
}

export interface StemPeaksData {
  /** Frames in the stem (one loop pass). */
  loopFrames: number;
  sampleRate: number;
  levels: PeakLevelData[];
}

/** Collects a stem's finest peaks from pieces of any size, in any order; {@link levels} adds the coarser ones. */
export class PeakCollector {
  private readonly min: Float32Array;
  private readonly max: Float32Array;

  constructor(private readonly frames: number) {
    const count = Math.ceil(frames / PEAK_LEVELS[0]);
    this.min = new Float32Array(count).fill(Infinity);
    this.max = new Float32Array(count).fill(-Infinity);
  }

  /** One channel of `n` frames that begin at frame `start` of the stem: `data[offset + i * stride]`. */
  add(start: number, data: Float32Array, n: number, offset = 0, stride = 1): void {
    const finest = PEAK_LEVELS[0];
    const { min, max } = this;
    for (let i = 0; i < n; i++) {
      const bucket = Math.floor((start + i) / finest);
      const v = data[offset + i * stride];
      if (v < min[bucket]) min[bucket] = v;
      if (v > max[bucket]) max[bucket] = v;
    }
  }

  levels(): PeakLevelData[] {
    const finest = { samplesPerPeak: PEAK_LEVELS[0], min: settle(this.min), max: settle(this.max) };
    const levels: PeakLevelData[] = [finest];
    for (let i = 1; i < PEAK_LEVELS.length; i++) {
      levels.push(mergeLevel(levels[i - 1], PEAK_LEVELS[i], PEAK_LEVELS[i] / PEAK_LEVELS[i - 1], this.frames));
    }
    return levels;
  }
}

/** Within [-1, 1]; a bucket nothing was read into is silent. */
function settle(values: Float32Array): Float32Array {
  return values.map((v) => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0));
}

/** A coarser level from a finer one (each bucket = `factor` finer buckets). */
function mergeLevel(finer: PeakLevelData, samplesPerPeak: number, factor: number, frames: number): PeakLevelData {
  const count = Math.ceil(frames / samplesPerPeak);
  const min = new Float32Array(count);
  const max = new Float32Array(count);
  for (let b = 0; b < count; b++) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = b * factor; k < Math.min((b + 1) * factor, finer.min.length); k++) {
      if (finer.min[k] < lo) lo = finer.min[k];
      if (finer.max[k] > hi) hi = finer.max[k];
    }
    min[b] = Number.isFinite(lo) ? lo : 0;
    max[b] = Number.isFinite(hi) ? hi : 0;
  }
  return { samplesPerPeak, min, max };
}
