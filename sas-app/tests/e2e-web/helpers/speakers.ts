import type { Page } from '@playwright/test';

/** What a page sends to the speakers, whoever plays into them. */
export type Speakers = {
  /** The loudest of the last moment on each side, in dB. */
  heard: () => [left: number, right: number];
  /** The left side's samples from now on. */
  record: () => { read(): number[]; close(): void };
};

/** Call this before the page is loaded. */
export async function listenAtSpeakers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    const taps: AnalyserNode[] = [];
    let split: ChannelSplitterNode | undefined;
    // It listens where the sound is made: a page that is busy loses no block, which would look like a cut in the sound.
    const recorderCode = URL.createObjectURL(new Blob([`registerProcessor('test-recorder', class extends AudioWorkletProcessor {
      constructor() { super(); this.on = true; this.port.onmessage = () => { this.on = false; }; }
      process([input]) { if (this.on) this.port.postMessage(input[0] ? input[0].slice() : new Float32Array(128)); return this.on; }
    });`], { type: 'text/javascript' }));
    AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode & AudioParam, ...rest: number[]) {
      if (to instanceof AudioDestinationNode && this.context instanceof AudioContext) {
        if (split?.context !== this.context) {
          split = this.context.createChannelSplitter(2);
          taps.length = 0;
          void this.context.audioWorklet.addModule(recorderCode);
          for (const side of [0, 1]) {
            const tap = this.context.createAnalyser();
            tap.fftSize = 8192;
            connect.call(split, tap, side);
            taps.push(tap);
          }
        }
        connect.call(this, split);
      }
      return connect.call(this, to, ...rest);
    } as typeof connect;
    (window as unknown as Speakers).record = () => {
      const recorder = new AudioWorkletNode(split!.context, 'test-recorder', { numberOfOutputs: 1 });
      const samples: number[] = [];
      recorder.port.onmessage = ({ data }: MessageEvent<Float32Array>) => { samples.push(...data); };
      connect.call(split!, recorder, 0);
      connect.call(recorder, split!.context.destination);
      return { read: () => samples, close: () => { recorder.port.postMessage('end'); recorder.disconnect(); } };
    };
    (window as unknown as Speakers).heard = () => taps.map((tap) => {
      const samples = new Float32Array(tap.fftSize);
      tap.getFloatTimeDomainData(samples);
      return 20 * Math.log10(Math.max(1e-6, samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0)));
    }) as [number, number];
  });
}

/** The loudest of each side over a while, in dB. */
export const loudest = (page: Page, ms: number): Promise<[number, number]> => page.evaluate(async (time) => {
  const most: [number, number] = [-120, -120];
  for (const end = performance.now() + time; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    (window as unknown as Speakers).heard().forEach((db, side) => { most[side] = Math.max(most[side]!, db); });
  }
  return most;
}, ms);

/**
 * How loud the sound still is on its last sample before silence, beside its loudest one just before: 1 is a step, which is
 * heard as a click, and 0 a fade. `samples` begin while it sounds and end after at least five silent milliseconds.
 */
export function lastStep(samples: number[]): number {
  let quiet = 0;
  for (let i = samples.findIndex((x) => Math.abs(x) > 1e-4); i >= 0 && i < samples.length; i++) {
    quiet = Math.abs(samples[i]!) < 1e-7 ? quiet + 1 : 0;
    if (quiet < 240) continue;
    const last = i - quiet;
    const before = samples.slice(Math.max(0, last - 1000), last).reduce((max, x) => Math.max(max, Math.abs(x)), 0);
    return Math.abs(samples[last]!) / before;
  }
  throw new Error('No silence was heard');
}

/** How loud one pitch is in a stretch of the sound, in dB. */
export function pitchLevel(rate: number, samples: number[], pitch: number, from: number, length: number): number {
  const step = (2 * Math.PI * 440 * 2 ** ((pitch - 69) / 12)) / rate;
  let [re, im] = [0, 0];
  for (let i = 0; i < length; i += 1) {
    const x = (samples[from + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length));
    re += x * Math.cos(step * i);
    im += x * Math.sin(step * i);
  }
  return 20 * Math.log10(Math.max(1e-7, (4 * Math.hypot(re, im)) / length));
}
export const peak = (samples: number[], from: number, to: number): number => {
  let most = 0;
  for (let i = from; i < to; i += 1) most = Math.max(most, Math.abs(samples[i] ?? 0));
  return most;
};
/** The quietest 20 ms of a stretch, beside its loudest. */
export function quietest(samples: number[], from: number, to: number): number {
  let least = Infinity;
  for (let i = from; i + 960 <= to; i += 240) least = Math.min(least, peak(samples, i, i + 960));
  return 20 * Math.log10(Math.max(1e-7, least) / peak(samples, from, to));
}
