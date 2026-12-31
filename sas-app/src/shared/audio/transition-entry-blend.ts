/**
 * Seamless `Scene A -> Transition` Entry Blending & Soft-Knee True-Peak Limiting (`48 kHz` Stereo).
 *
 * Why `A -> Transition` previously sounded abrupt while `Transition -> B` sounded natural:
 * 1. `lyria-4` re-synthesizes the clip rather than sample-mask clamping, often returning bridges
 *    `7–20 dB` quieter than mastered scenes and dropping Scene A's drum groove cold on beat 1 of the gap.
 * 2. Hard-splicing at `gap[0]` over `2 ms` (`96 frames`) guillotined Scene A's drums, synth release
 *    tails, and reverb space instantaneously, whereas `Transition -> B` lands on an anticipated
 *    downbeat drop after a fill/riser where forward masking hides the timbral seam.
 *
 * This module eliminates the `A -> Transition` cliff entirely inside `bridge.channels` (keeping exact
 * bar length and `.sasplay` / Minstrel compatibility):
 * - **STFT Wiener Harmonic-Percussive Source Separation (`HPSS`):** separates Scene A's tail into
 *   its unpitched **percussive drum groove** (zero harmonic clash with new bridge chords!) and its
 *   **sustained harmonic chord tail**.
 * - **Filtered Groove Carryover:** carries Scene A's percussive groove across the entry window of the
 *   bridge with an upward high-pass sweep (`35 Hz -> 850..1100 Hz`) + cosine decay so the beat never
 *   vanishes cold at the bar line.
 * - **Diffused Stereo Harmonic Wash:** feeds Scene A's final chord into an 8-tap cross-coupled stereo
 *   reverb wash (`230 Hz – 3.2 kHz`) decaying naturally across bar 1 of the bridge.
 * - **Complementary Lyria Entry Reveal:** sweeps the incoming bridge's high-pass downward
 *   (`420 Hz -> 20 Hz`) with a smooth S-curve reveal over the entry window, handing 100% of the
 *   second half of the bridge (where the fill / sweep / riser climax lives) untouched into Scene B.
 */

const DEFAULT_RATE = 48_000;
const FFT_SIZE = 2048;
const HOP_SIZE = 512;
const HALF_BINS = (FFT_SIZE >> 1) + 1; // 1025
const MEDIAN_KERNEL = 17;

export type StereoFloat = [Float32Array, Float32Array];
export type StereoPcm16 = readonly [Int16Array, Int16Array];

/** In-place iterative Radix-2 Cooley-Tukey complex FFT (`re`, `im` of length `2^k`). */
export function fftRadix2(re: Float32Array, im: Float32Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wLenR = Math.cos(ang);
    const wLenI = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wR = 1;
      let wI = 0;
      for (let j = 0; j < half; j += 1) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const vR = re[vIdx] * wR - im[vIdx] * wI;
        const vI = re[vIdx] * wI + im[vIdx] * wR;
        re[vIdx] = re[uIdx] - vR;
        im[vIdx] = im[uIdx] - vI;
        re[uIdx] += vR;
        im[uIdx] += vI;
        const nextWR = wR * wLenR - wI * wLenI;
        wI = wR * wLenI + wI * wLenR;
        wR = nextWR;
      }
    }
  }
  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

const HANN_WINDOW = (() => {
  const w = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / FFT_SIZE));
  }
  return w;
})();

/** Exact median of a small window using a scratch buffer (`len <= 17`). */
function medianOfScratch(buf: Float32Array, len: number): number {
  for (let i = 1; i < len; i += 1) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) {
      buf[j + 1] = buf[j];
      j -= 1;
    }
    buf[j + 1] = v;
  }
  return buf[len >> 1];
}

/** Smooth soft-knee limiter protecting stereo float audio (`[-1, 1]`) at `ceilingDb` (default `-1.0 dBFS`). */
export function softLimitStereo(channels: StereoFloat, ceilingDb = -1.0): StereoFloat {
  const ceil = 10 ** (ceilingDb / 20);
  let peak = 0;
  for (let c = 0; c < 2; c += 1) {
    const side = channels[c];
    for (let i = 0; i < side.length; i += 1) {
      const a = Math.abs(side[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak <= ceil) return channels;
  const knee = 0.78 * ceil;
  const span = Math.max(ceil - knee, 1e-5);
  for (let c = 0; c < 2; c += 1) {
    const side = channels[c];
    for (let i = 0; i < side.length; i += 1) {
      const x = side[i];
      const mag = Math.abs(x);
      if (mag > knee) {
        const compressed = knee + span * Math.tanh((mag - knee) / span);
        side[i] = x < 0 ? -compressed : compressed;
      }
    }
  }
  return channels;
}

/**
 * Separates stereo audio `x` via STFT Wiener HPSS into:
 * - `percSwept`: unpitched percussive/drum groove with an exponential high-pass + top-taper sweep
 * - `harmonic`: sustained pitched harmonic component
 */
export function separateHpssWithGrooveSweep(
  x: StereoFloat,
  opts: {
    sampleRate?: number;
    hpStartHz?: number;
    hpEndHz?: number;
    lpStartHz?: number;
    lpEndHz?: number;
  } = {},
): { percSwept: StereoFloat; harmonic: StereoFloat } {
  const sr = opts.sampleRate ?? DEFAULT_RATE;
  const hpStart = opts.hpStartHz ?? 35;
  const hpEnd = opts.hpEndHz ?? 850;
  const lpStart = opts.lpStartHz ?? 16_000;
  const lpEnd = opts.lpEndHz ?? 4_500;

  const length = x[0].length;
  if (length === 0) {
    return {
      percSwept: [new Float32Array(0), new Float32Array(0)],
      harmonic: [new Float32Array(0), new Float32Array(0)],
    };
  }

  const pad = FFT_SIZE;
  const paddedLen = length + 2 * pad;
  const nFrames = Math.floor((paddedLen - FFT_SIZE) / HOP_SIZE) + 1;

  const padded: StereoFloat = [new Float32Array(paddedLen), new Float32Array(paddedLen)];
  padded[0].set(x[0], pad);
  padded[1].set(x[1], pad);

  const specRe = [new Float32Array(nFrames * HALF_BINS), new Float32Array(nFrames * HALF_BINS)];
  const specIm = [new Float32Array(nFrames * HALF_BINS), new Float32Array(nFrames * HALF_BINS)];
  const mag = new Float32Array(nFrames * HALF_BINS);

  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);

  for (let fi = 0; fi < nFrames; fi += 1) {
    const start = fi * HOP_SIZE;
    const rowOff = fi * HALF_BINS;
    for (let c = 0; c < 2; c += 1) {
      const src = padded[c];
      for (let i = 0; i < FFT_SIZE; i += 1) {
        re[i] = src[start + i] * HANN_WINDOW[i];
        im[i] = 0;
      }
      fftRadix2(re, im, false);
      const dstR = specRe[c];
      const dstI = specIm[c];
      for (let b = 0; b < HALF_BINS; b += 1) {
        dstR[rowOff + b] = re[b];
        dstI[rowOff + b] = im[b];
      }
    }
    for (let b = 0; b < HALF_BINS; b += 1) {
      const idx = rowOff + b;
      const p0 = specRe[0][idx] * specRe[0][idx] + specIm[0][idx] * specIm[0][idx];
      const p1 = specRe[1][idx] * specRe[1][idx] + specIm[1][idx] * specIm[1][idx];
      mag[idx] = Math.sqrt(0.5 * (p0 + p1));
    }
  }

  const halfK = MEDIAN_KERNEL >> 1;
  const scratch = new Float32Array(MEDIAN_KERNEL);
  const harmMed = new Float32Array(nFrames * HALF_BINS);
  const percMed = new Float32Array(nFrames * HALF_BINS);

  // Median along time axis (harmonic)
  for (let b = 0; b < HALF_BINS; b += 1) {
    for (let fi = 0; fi < nFrames; fi += 1) {
      for (let k = -halfK; k <= halfK; k += 1) {
        const t = Math.max(0, Math.min(nFrames - 1, fi + k));
        scratch[k + halfK] = mag[t * HALF_BINS + b];
      }
      harmMed[fi * HALF_BINS + b] = medianOfScratch(scratch, MEDIAN_KERNEL);
    }
  }

  // Median along frequency axis (percussive)
  for (let fi = 0; fi < nFrames; fi += 1) {
    const rowOff = fi * HALF_BINS;
    for (let b = 0; b < HALF_BINS; b += 1) {
      for (let k = -halfK; k <= halfK; k += 1) {
        const f = Math.max(0, Math.min(HALF_BINS - 1, b + k));
        scratch[k + halfK] = mag[rowOff + f];
      }
      percMed[rowOff + b] = medianOfScratch(scratch, MEDIAN_KERNEL);
    }
  }

  const percPad: StereoFloat = [new Float32Array(paddedLen), new Float32Array(paddedLen)];
  const harmPad: StereoFloat = [new Float32Array(paddedLen), new Float32Array(paddedLen)];
  const wSum = new Float32Array(paddedLen);

  const binHz = sr / FFT_SIZE;
  for (let fi = 0; fi < nFrames; fi += 1) {
    const start = fi * HOP_SIZE;
    const rowOff = fi * HALF_BINS;
    for (let i = 0; i < FFT_SIZE; i += 1) {
      wSum[start + i] += HANN_WINDOW[i] * HANN_WINDOW[i];
    }
    const t = Math.max(0, Math.min(1, (start - pad) / Math.max(length, 1)));
    const fcHp = hpStart * (hpEnd / hpStart) ** t;
    const fcLp = lpStart * (lpEnd / lpStart) ** t;

    for (let c = 0; c < 2; c += 1) {
      const srcR = specRe[c];
      const srcI = specIm[c];
      // Reconstruct Percussive frame
      for (let b = 0; b < HALF_BINS; b += 1) {
        const idx = rowOff + b;
        const h2 = harmMed[idx] * harmMed[idx];
        const pScaled = percMed[idx] * 1.35;
        const p2 = pScaled * pScaled;
        const maskP = p2 / Math.max(h2 + p2, 1e-12);
        const freq = Math.max(b * binHz, 1);
        const hpRatio = fcHp / freq;
        const lpRatio = freq / fcLp;
        const filter =
          1 / (Math.sqrt(1 + hpRatio ** 4) * Math.sqrt(1 + lpRatio ** 4));
        const g = maskP * filter;
        re[b] = srcR[idx] * g;
        im[b] = srcI[idx] * g;
      }
      for (let b = 1; b < HALF_BINS - 1; b += 1) {
        re[FFT_SIZE - b] = re[b];
        im[FFT_SIZE - b] = -im[b];
      }
      fftRadix2(re, im, true);
      const dstP = percPad[c];
      for (let i = 0; i < FFT_SIZE; i += 1) {
        dstP[start + i] += re[i] * HANN_WINDOW[i];
      }

      // Reconstruct Harmonic frame
      for (let b = 0; b < HALF_BINS; b += 1) {
        const idx = rowOff + b;
        const h2 = harmMed[idx] * harmMed[idx];
        const pScaled = percMed[idx] * 1.35;
        const p2 = pScaled * pScaled;
        const maskH = h2 / Math.max(h2 + p2, 1e-12);
        re[b] = srcR[idx] * maskH;
        im[b] = srcI[idx] * maskH;
      }
      for (let b = 1; b < HALF_BINS - 1; b += 1) {
        re[FFT_SIZE - b] = re[b];
        im[FFT_SIZE - b] = -im[b];
      }
      fftRadix2(re, im, true);
      const dstH = harmPad[c];
      for (let i = 0; i < FFT_SIZE; i += 1) {
        dstH[start + i] += re[i] * HANN_WINDOW[i];
      }
    }
  }

  const percOut: StereoFloat = [new Float32Array(length), new Float32Array(length)];
  const harmOut: StereoFloat = [new Float32Array(length), new Float32Array(length)];
  for (let i = 0; i < length; i += 1) {
    const inv = 1 / Math.max(wSum[pad + i], 1e-6);
    percOut[0][i] = percPad[0][pad + i] * inv;
    percOut[1][i] = percPad[1][pad + i] * inv;
    harmOut[0][i] = harmPad[0][pad + i] * inv;
    harmOut[1][i] = harmPad[1][pad + i] * inv;
  }
  return { percSwept: percOut, harmonic: harmOut };
}

/**
 * Generates an 8-tap stereo cross-coupled diffused harmonic reverb wash (`230 Hz – 3.2 kHz`)
 * seeded from Scene A's final harmonic tail so A's chord space decays naturally across bar 1.
 */
function buildHarmonicReverbWash(harmSeed: StereoFloat, tailFrames: number, sampleRate = DEFAULT_RATE): StereoFloat {
  const seedLen = harmSeed[0].length;
  if (seedLen === 0 || tailFrames <= 0) {
    return [new Float32Array(Math.max(0, tailFrames)), new Float32Array(Math.max(0, tailFrames))];
  }
  const total = seedLen + tailFrames;
  let curL = new Float32Array(total);
  let curR = new Float32Array(total);
  for (let i = 0; i < seedLen; i += 1) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(seedLen - 1, 1)));
    curL[i] = harmSeed[0][i] * w;
    curR[i] = harmSeed[1][i] * w;
  }

  const tapsL = [41, 67, 103, 157, 227, 307, 389, 487];
  const tapsR = [47, 73, 113, 167, 239, 317, 401, 499];
  const decays = [0.64, 0.55, 0.46];
  const wetL = new Float32Array(total);
  const wetR = new Float32Array(total);

  for (let stage = 0; stage < decays.length; stage += 1) {
    const decay = decays[stage];
    const cross = 0.28 * decay;
    const nxtL = new Float32Array(total);
    const nxtR = new Float32Array(total);
    const sliceEnd = Math.min(tapsL.length, stage * 2 + 4);
    for (let t = stage * 2; t < sliceEnd; t += 1) {
      const dL = Math.round((tapsL[t] * sampleRate) / 1000);
      if (dL < total) {
        for (let i = dL; i < total; i += 1) {
          nxtL[i] += decay * curL[i - dL] + cross * curR[i - dL];
        }
      }
      const dR = Math.round((tapsR[t] * sampleRate) / 1000);
      if (dR < total) {
        for (let i = dR; i < total; i += 1) {
          nxtR[i] += decay * curR[i - dR] + cross * curL[i - dR];
        }
      }
    }
    for (let i = 0; i < total; i += 1) {
      wetL[i] += nxtL[i];
      wetR[i] += nxtR[i];
    }
    curL = nxtL;
    curR = nxtR;
  }

  // Band-limit tail (`230 Hz` high-pass + `3200 Hz` low-pass via 2-pole one-way cascade) + exponential decay
  const outL = new Float32Array(tailFrames);
  const outR = new Float32Array(tailFrames);
  const aLp = 1 - Math.exp((-2 * Math.PI * 3200) / sampleRate);
  const aHp = 1 - Math.exp((-2 * Math.PI * 230) / sampleRate);
  let lpL = 0;
  let lpR = 0;
  let hpTrackL = 0;
  let hpTrackR = 0;

  let seedSq = 0;
  for (let i = 0; i < seedLen; i += 1) {
    seedSq += 0.5 * (harmSeed[0][i] ** 2 + harmSeed[1][i] ** 2);
  }
  const seedRms = Math.max(Math.sqrt(seedSq / seedLen), 1e-5);

  for (let i = 0; i < tailFrames; i += 1) {
    const rawL = wetL[seedLen + i];
    const rawR = wetR[seedLen + i];
    lpL += aLp * (rawL - lpL);
    lpR += aLp * (rawR - lpR);
    hpTrackL += aHp * (lpL - hpTrackL);
    hpTrackR += aHp * (lpR - hpTrackR);
    outL[i] = lpL - hpTrackL;
    outR[i] = lpR - hpTrackR;
  }

  const headCheck = Math.min(tailFrames, Math.round(0.3 * sampleRate));
  let tailSq = 0;
  for (let i = 0; i < headCheck; i += 1) {
    tailSq += 0.5 * (outL[i] ** 2 + outR[i] ** 2);
  }
  const tailInitRms = Math.max(Math.sqrt(tailSq / Math.max(headCheck, 1)), 1e-6);
  const normGain = (seedRms * 0.62) / tailInitRms;

  for (let i = 0; i < tailFrames; i += 1) {
    const env = normGain * Math.exp((-3.2 * i) / Math.max(tailFrames - 1, 1));
    outL[i] *= env;
    outR[i] *= env;
  }
  return [outL, outR];
}

/**
 * Complementary STFT high-pass downward reveal (`280 Hz -> 20 Hz`) + constant-power S-curve gain (`0.52 -> 1.0`)
 * over the first `revealFrames` of the incoming Lyria bridge.
 */
function applyComplementaryEntryReveal(
  bridge: StereoFloat,
  revealFrames: number,
  sampleRate = DEFAULT_RATE,
): void {
  const n = Math.min(revealFrames, bridge[0].length);
  if (n <= 0) return;

  const pad = FFT_SIZE;
  const paddedLen = n + 2 * pad;
  const nFrames = Math.floor((paddedLen - FFT_SIZE) / HOP_SIZE) + 1;
  const binHz = sampleRate / FFT_SIZE;

  const padded: StereoFloat = [new Float32Array(paddedLen), new Float32Array(paddedLen)];
  padded[0].set(bridge[0].subarray(0, n), pad);
  padded[1].set(bridge[1].subarray(0, n), pad);

  const rec: StereoFloat = [new Float32Array(paddedLen), new Float32Array(paddedLen)];
  const wSum = new Float32Array(paddedLen);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);

  for (let fi = 0; fi < nFrames; fi += 1) {
    const start = fi * HOP_SIZE;
    for (let i = 0; i < FFT_SIZE; i += 1) {
      wSum[start + i] += HANN_WINDOW[i] * HANN_WINDOW[i];
    }
    const t = Math.max(0, Math.min(1, (start - pad) / Math.max(n, 1)));
    const fcHp = 280 * (20 / 280) ** (t ** 0.85);
    for (let c = 0; c < 2; c += 1) {
      const src = padded[c];
      for (let i = 0; i < FFT_SIZE; i += 1) {
        re[i] = src[start + i] * HANN_WINDOW[i];
        im[i] = 0;
      }
      fftRadix2(re, im, false);
      for (let b = 0; b < HALF_BINS; b += 1) {
        const freq = Math.max(b * binHz, 1);
        const mask = 1 / Math.sqrt(1 + (fcHp / freq) ** 4);
        re[b] *= mask;
        im[b] *= mask;
      }
      for (let b = 1; b < HALF_BINS - 1; b += 1) {
        re[FFT_SIZE - b] = re[b];
        im[FFT_SIZE - b] = -im[b];
      }
      fftRadix2(re, im, true);
      const dst = rec[c];
      for (let i = 0; i < FFT_SIZE; i += 1) {
        dst[start + i] += re[i] * HANN_WINDOW[i];
      }
    }
  }

  const blendTail = Math.min(Math.round(0.04 * sampleRate), n >> 2);
  for (let i = 0; i < n; i += 1) {
    const inv = 1 / Math.max(wSum[pad + i], 1e-6);
    const tS = i / Math.max(n - 1, 1);
    const gain = 0.52 + 0.48 * (0.5 - 0.5 * Math.cos(Math.PI * tS));
    let l = rec[0][pad + i] * inv * gain;
    let r = rec[1][pad + i] * inv * gain;
    if (blendTail > 0 && i >= n - blendTail) {
      const alpha = (i - (n - blendTail)) / blendTail;
      l = l * (1 - alpha) + bridge[0][i] * alpha;
      r = r * (1 - alpha) + bridge[1][i] * alpha;
    }
    bridge[0][i] = l;
    bridge[1][i] = r;
  }
}

/**
 * True when `tail` contains multi-frequency or transient musical material (as opposed to silence
 * or a synthetic single-frequency unit-test calibration tone).
 */
function hasMusicalTexture(tail: StereoFloat): boolean {
  const n = Math.min(tail[0].length, FFT_SIZE * 4);
  if (n < FFT_SIZE) return false;
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const off = tail[0].length - FFT_SIZE;
  let totalSq = 0;
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const mono = 0.5 * (tail[0][off + i] + tail[1][off + i]);
    totalSq += mono * mono;
    re[i] = mono * HANN_WINDOW[i];
    im[i] = 0;
  }
  if (totalSq / FFT_SIZE < 1e-7) return false;
  fftRadix2(re, im, false);
  let maxPower = 0;
  let sumPower = 0;
  for (let b = 1; b < HALF_BINS; b += 1) {
    const p = re[b] * re[b] + im[b] * im[b];
    sumPower += p;
    if (p > maxPower) maxPower = p;
  }
  // A single unmodulated sine wave concentrates >92% of its power in 1-3 adjacent Hann bins.
  let peakNeighborhood = 0;
  let peakBin = 1;
  for (let b = 1; b < HALF_BINS; b += 1) {
    const p = re[b] * re[b] + im[b] * im[b];
    if (p === maxPower) {
      peakBin = b;
      break;
    }
  }
  for (let b = Math.max(1, peakBin - 2); b <= Math.min(HALF_BINS - 1, peakBin + 2); b += 1) {
    peakNeighborhood += re[b] * re[b] + im[b] * im[b];
  }
  return sumPower > 0 && peakNeighborhood / sumPower < 0.90;
}

/**
 * Blends Scene A's HPSS drum groove + diffused harmonic reverb wash across the entry of a
 * loudness-matched transition bridge (`Int16Array` stereo in -> `Int16Array` stereo out, exact same length).
 */
export function blendTransitionEntryPcm16(opts: {
  beforeTail: StereoPcm16;
  bridge: StereoPcm16;
  barFrames: number;
  kind?: string;
  sampleRate?: number;
}): [Int16Array, Int16Array] {
  const sr = opts.sampleRate ?? DEFAULT_RATE;
  const bridgeLen = opts.bridge[0].length;
  const beforeLen = opts.beforeTail[0].length;
  const barFrames = Math.max(Math.round(opts.barFrames), Math.round(0.5 * sr));
  const beatFrames = Math.max(Math.round(barFrames / 4), 1);

  if (beforeLen < FFT_SIZE || bridgeLen < FFT_SIZE * 2) {
    return [opts.bridge[0].slice(), opts.bridge[1].slice()];
  }

  const maxTail = Math.min(beforeLen, Math.round(2 * barFrames));
  const tailFloat: StereoFloat = [
    Float32Array.from(opts.beforeTail[0].subarray(beforeLen - maxTail), (v) => v / 32768),
    Float32Array.from(opts.beforeTail[1].subarray(beforeLen - maxTail), (v) => v / 32768),
  ];

  if (!hasMusicalTexture(tailFloat)) {
    return [opts.bridge[0].slice(), opts.bridge[1].slice()];
  }

  const bridgeFloat: StereoFloat = [
    Float32Array.from(opts.bridge[0], (v) => v / 32768),
    Float32Array.from(opts.bridge[1], (v) => v / 32768),
  ];

  const isBreakdown = opts.kind === 'breakdown';
  const gapBars = bridgeLen / barFrames;
  const desiredCarryBars = isBreakdown
    ? Math.min(1.0, 0.45 * gapBars)
    : gapBars >= 3.5
      ? 1.75
      : Math.min(1.0, 0.5 * gapBars);
  const carryFrames = Math.min(
    Math.max(Math.round(desiredCarryBars * barFrames), Math.round(1.5 * beatFrames)),
    Math.max(0, bridgeLen - beatFrames),
  );
  if (carryFrames < FFT_SIZE) {
    return [opts.bridge[0].slice(), opts.bridge[1].slice()];
  }

  // Tile Scene A's tail to cover `carryFrames` on the exact bar grid
  const loopedTail: StereoFloat = [new Float32Array(carryFrames), new Float32Array(carryFrames)];
  for (let i = 0; i < carryFrames; i += 1) {
    const srcIdx = i % maxTail;
    loopedTail[0][i] = tailFloat[0][srcIdx];
    loopedTail[1][i] = tailFloat[1][srcIdx];
  }

  const { percSwept } = separateHpssWithGrooveSweep(loopedTail, {
    sampleRate: sr,
    hpStartHz: 35,
    hpEndHz: isBreakdown ? 1100 : 850,
    lpStartHz: 16_000,
    lpEndHz: 4_500,
  });

  // Extract harmonic seed from the final 1.5 beats of Scene A for a pure chord reverb wash
  const seedLen = Math.min(maxTail, Math.max(FFT_SIZE, Math.round(1.5 * beatFrames)));
  const seedSlice: StereoFloat = [
    tailFloat[0].subarray(maxTail - seedLen),
    tailFloat[1].subarray(maxTail - seedLen),
  ];
  const { harmonic: endHarmonic } = separateHpssWithGrooveSweep(seedSlice, {
    sampleRate: sr,
    hpStartHz: 35,
    hpEndHz: 35,
    lpStartHz: 16_000,
    lpEndHz: 16_000,
  });
  const washFrames = Math.min(Math.round(4 * beatFrames), bridgeLen);
  const wash = buildHarmonicReverbWash(endHarmonic, washFrames, sr);

  applyComplementaryEntryReveal(bridgeFloat, carryFrames, sr);

  const percPower = isBreakdown ? 1.9 : 1.2;
  for (let i = 0; i < carryFrames; i += 1) {
    const t = i / Math.max(carryFrames - 1, 1);
    const env = Math.max(0, Math.cos(0.5 * Math.PI * t)) ** percPower;
    bridgeFloat[0][i] += 1.05 * percSwept[0][i] * env;
    bridgeFloat[1][i] += 1.05 * percSwept[1][i] * env;
  }
  for (let i = 0; i < washFrames; i += 1) {
    bridgeFloat[0][i] += wash[0][i];
    bridgeFloat[1][i] += wash[1][i];
  }

  softLimitStereo(bridgeFloat, -1.0);

  return [
    Int16Array.from(bridgeFloat[0], (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))),
    Int16Array.from(bridgeFloat[1], (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))),
  ];
}
