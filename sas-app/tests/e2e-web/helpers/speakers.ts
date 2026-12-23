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
    AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode & AudioParam, ...rest: number[]) {
      if (to instanceof AudioDestinationNode && this.context instanceof AudioContext) {
        if (split?.context !== this.context) {
          split = this.context.createChannelSplitter(2);
          taps.length = 0;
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
      const from = split!;
      const recorder = (from.context as AudioContext).createScriptProcessor(1024, 1, 1);
      const samples: number[] = [];
      recorder.onaudioprocess = ({ inputBuffer }) => { samples.push(...inputBuffer.getChannelData(0)); };
      connect.call(from, recorder, 0);
      connect.call(recorder, from.context.destination);
      return { read: () => samples, close: () => recorder.disconnect() };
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
