// The Core meter's motion, ported from cantrips-audio-dsp c4410459 crates/cantrips/src/meter/ballistics.rs
// (shared by Core): a falling peak at 20 dB/s, a 1.5 s peak hold, and 300 ms RMS smoothing. #682 item 04.
//
// Core feeds it every audio block. The browser meter feeds it at each UI read: the block is the time since the
// last read, measured in frames on the audio clock, with the analyser's window as that block's peak and mean
// square. So the decay and smoothing no longer depend on how often the UI polls (the old x0.9 per read did).
// The remaining difference: content between reads that falls outside the analyser window is not seen. An
// AudioWorklet meter that sees every block would close that gap.

export const BALLISTICS = { decayDbPerS: 20, holdS: 1.5, rmsTauS: 0.3 } as const;

export type MeterReading = { peak: number[]; hold: number[]; rms: number[]; clips: number };

export function coefficients(sampleRate: number, frames: number) {
  const rate = Math.max(1, sampleRate);
  return {
    peakDecay: Math.fround(Math.pow(10, (-BALLISTICS.decayDbPerS * frames) / (20 * rate))),
    rmsSmoothing: Math.fround(1 - Math.exp(-frames / (BALLISTICS.rmsTauS * rate))),
    holdFrames: Math.round(BALLISTICS.holdS * rate),
    frames,
  };
}

export class CoreBallistics {
  private peak: number[];
  private hold: number[];
  private sinceHold: number[];
  private meanSquare: number[];
  private clips = 0;

  constructor(private readonly channels = 2) {
    this.peak = new Array(channels).fill(0);
    this.hold = new Array(channels).fill(0);
    this.sinceHold = new Array(channels).fill(0);
    this.meanSquare = new Array(channels).fill(0);
  }

  process(blockPeak: number[], blockMeanSquare: number[], c: ReturnType<typeof coefficients>): MeterReading {
    const out: MeterReading = { peak: [], hold: [], rms: [], clips: 0 };
    for (let ch = 0; ch < this.channels; ch++) {
      const p = Math.fround(blockPeak[ch]);
      const peak = Math.max(p, Math.fround(this.peak[ch] * c.peakDecay));
      this.peak[ch] = peak;
      if (p >= this.hold[ch]) {
        this.hold[ch] = p;
        this.sinceHold[ch] = 0;
      } else {
        this.sinceHold[ch] = Math.min(0xffffffff, this.sinceHold[ch] + c.frames);
        if (this.sinceHold[ch] >= c.holdFrames) this.hold[ch] = peak;
      }
      const m = Math.fround(this.meanSquare[ch] + Math.fround(c.rmsSmoothing * (blockMeanSquare[ch] - this.meanSquare[ch])));
      this.meanSquare[ch] = m;
      out.peak.push(peak);
      out.hold.push(this.hold[ch]);
      out.rms.push(Math.sqrt(Math.max(0, m)));
    }
    if (blockPeak.some(p => p >= 1)) this.clips = (this.clips + 1) >>> 0;
    out.clips = this.clips;
    return out;
  }

  reset(): void {
    this.peak.fill(0);
    this.hold.fill(0);
    this.sinceHold.fill(0);
    this.meanSquare.fill(0);
    this.clips = 0;
  }
}
