// The frozen mixer vectors (mixer-vectors.json, beside this file), typed for the Web mixer's tests. The JSON says
// where each value comes from and the rule that gives it.
import * as fs from 'fs';
import * as path from 'path';

export type Frame = [number, number];

export interface MixerVectors {
  /** A unity-gain track fader at each pan: the pan after the intent rule, and the left and right gains. */
  trackGains: { rows: Array<{ pan: number; intent: number; gains: Frame }> };
  /** A stereo frame through a unity-gain track fader (`out`) and through a StereoPannerNode. */
  trackFaderStereo: { rows: Array<{ in: Frame; pan: number; out: Frame; stereoPanner: Frame }> };
  /** An anti-phase frame through a unity-gain track fader, and the mono sum of the result. */
  trackFaderAntiphase: { rows: Array<{ in: Frame; pan: number; out: Frame; monoSum: number; stereoPanner: Frame }> };
  /** A mono unit impulse in one block: the meter after that block, and its peak after one more silent block. */
  impulseMeter: { rate: number; blockFrames: number; peak: number; peakNextBlock: number; rms: number; rmsDb: number };
  /** Two unity tracks summed before the master fader. */
  masterSum: { sumBeforeMaster: number; sumBeforeMasterDb: number };
  /** The fader ramp's length in samples at each sample rate. */
  ramp: { rows: Array<{ rate: number; steps: number }> };
  /** Eight stereo frames at four pans, through a track fader and through a StereoPannerNode. */
  frames: { input: Frame[]; pans: Array<{ pan: number; trackFader: Frame[]; stereoPanner: Frame[] }> };
}

export const MIXER_VECTORS = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'mixer-vectors.json'), 'utf8'),
) as MixerVectors;

/** The vectors are rounded to 6 decimals: this many digits agree. */
export const VECTOR_DIGITS = 5;
