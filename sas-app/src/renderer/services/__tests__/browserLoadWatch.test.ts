/** A computer that cannot make the sound in time: when the worklet says so, and when the page shows it. */
import { readFileSync } from 'fs';
import { join } from 'path';

type Processor = { port: { postMessage: (behind: boolean) => void }; process(): boolean };
const RATE = 48000;

/** What the shipped worklet says while each second of the computer's clock makes `speed` seconds of sound, in blocks as a device asks for them. */
function said(parts: readonly { seconds: number; speed: number }[], pauseAfterFirst = 0): { at: number; behind: boolean }[] {
  let wall = 0;
  let Made: (new () => Processor) | undefined;
  const heard: { at: number; behind: boolean }[] = [];
  class Base { port = { postMessage: (behind: boolean): void => { heard.push({ at: wall / 1000, behind }); } }; }
  const code = readFileSync(join(__dirname, '../../../../public/load-watch/worklet.js'), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', 'Date', code)(
    Base, (_: string, made: new () => Processor) => { Made = made; }, RATE, { now: () => Math.floor(wall) });
  const node = new Made!();
  for (const [i, { seconds, speed }] of parts.entries()) {
    for (const end = wall + seconds * 1000; wall < end;) {
      for (let block = 0; block < 8; block++) node.process();
      wall += ((8 * 128) / RATE / speed) * 1000;
    }
    if (i === 0) wall += pauseAfterFirst;
  }
  return heard;
}

describe('the worklet', () => {
  it('says nothing while the sound is made in time, nor after the computer slept', () => {
    expect(said([{ seconds: 10, speed: 1 }])).toEqual([]);
    expect(said([{ seconds: 5, speed: 1 }, { seconds: 5, speed: 1 }], 3_600_000)).toEqual([]);
  });

  it('says nothing about one hitch of a tenth of a second', () => {
    expect(said([{ seconds: 5, speed: 1 }, { seconds: 0.1, speed: 0.1 }, { seconds: 5, speed: 1 }])).toEqual([]);
  });

  it('says it after about two seconds of 90 percent, goes on saying it, and says once that it is over', () => {
    const heard = said([{ seconds: 5, speed: 1 }, { seconds: 6, speed: 0.9 }, { seconds: 6, speed: 1 }]);
    expect(heard[0]!.behind).toBe(true);
    expect(heard[0]!.at).toBeGreaterThan(5.4);
    expect(heard[0]!.at).toBeLessThan(7.6);
    expect(heard.filter(({ behind }) => !behind)).toHaveLength(1);
    expect(heard.at(-1)!.behind).toBe(false);
    expect(heard.at(-1)!.at).toBeLessThan(14);
  });
});

describe('the page', () => {
  /** A fresh page: whether it is shown belongs to the page, not to one watch. */
  const load = (): typeof import('../browserLoadWatch') => {
    let made!: typeof import('../browserLoadWatch');
    jest.isolateModules(() => { made = jest.requireActual<typeof made>('../browserLoadWatch'); });
    return made;
  };

  it('shows it while it plays and is behind, at most once a minute', () => {
    const { LoadWatch, cannotKeepUp } = load();
    let playing = true;
    const watch = new LoadWatch(() => playing);
    watch.hear(true, 1000);
    expect(cannotKeepUp()).toBe(true);
    watch.hear(false, 7000);
    expect(cannotKeepUp()).toBe(false);
    watch.hear(true, 30_000);
    expect(cannotKeepUp()).toBe(false);
    watch.hear(true, 61_000);
    expect(cannotKeepUp()).toBe(true);
    playing = false;
    watch.hear(true, 62_000);
    expect(cannotKeepUp()).toBe(false);
  });

  it('comes again within the minute when it is behind for seconds, and not for a hitch', () => {
    const { LoadWatch, cannotKeepUp } = load();
    const watch = new LoadWatch(() => true);
    watch.hear(true, 1000);
    watch.hear(false, 7000);
    watch.hear(true, 13_000);
    watch.hear(false, 14_000);
    watch.hear(true, 15_000);
    watch.hear(true, 17_000);
    expect(cannotKeepUp()).toBe(false);
    watch.hear(true, 18_000);
    expect(cannotKeepUp()).toBe(true);
    watch.hear(false, 24_000);
    expect(cannotKeepUp()).toBe(false);
  });

  it('stays long enough to be read when it is over at once, and goes with Stop', () => {
    jest.useFakeTimers({ now: 1000 });
    const { LoadWatch, cannotKeepUp } = load();
    let playing = true;
    const watch = new LoadWatch(() => playing);
    watch.hear(true);
    jest.setSystemTime(1500);
    watch.hear(false);
    expect(cannotKeepUp()).toBe(true);
    jest.advanceTimersByTime(4500);
    expect(cannotKeepUp()).toBe(false);
    jest.setSystemTime(100_000);
    watch.hear(true);
    playing = false;
    watch.hear(false);
    expect(cannotKeepUp()).toBe(false);
    jest.useRealTimers();
  });

  it('says nothing while a file is made', async () => {
    const { LoadWatch, cannotKeepUp, renderOffline } = load();
    const watch = new LoadWatch(() => true);
    let finish!: (audio: AudioBuffer) => void;
    const file = renderOffline({ startRendering: () => new Promise((resolve) => { finish = resolve; }) } as unknown as OfflineAudioContext);
    watch.hear(true, 1000);
    expect(cannotKeepUp()).toBe(false);
    finish({} as AudioBuffer);
    await file;
    watch.hear(true, 2000);
    expect(cannotKeepUp()).toBe(true);
  });
});
