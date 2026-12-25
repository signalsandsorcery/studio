import { BrowserTakes, takeWav, type Take } from '../browserTakes';

const RATE = 48000;
const ns = (frame: number): number => (frame / RATE) * 1e9;
/** Blocks whose samples count up from the first frame, so a sample names the frame it came from. */
const block = (frame: number, length: number, zero = 1000): { frame: number; samples: Int16Array; peak: number } =>
  ({ frame, samples: Int16Array.from({ length }, (_, i) => frame - zero + i), peak: 0 });

function record(run: (takes: BrowserTakes) => void): Take[] {
  const out: Take[] = [];
  run(new BrowserTakes(RATE, (take) => out.push(take)));
  return out;
}

describe('takes cut from one recording', () => {
  it('cuts on the exact frame, inside a block, and loses nothing', () => {
    const takes = record((t) => {
      t.add(block(1000, 1024));
      t.add(block(2024, 1024));
      t.cutAt(ns(1777));
      t.add(block(3048, 500));
      t.end();
    });
    expect(takes.map(({ index, start, end }) => [index, start, end])).toEqual([[0, 0, 777], [1, 777, 2548]]);
    expect(takes[0].boundaryNs).toBeCloseTo(ns(1777));
    expect(takes[1].boundaryNs).toBeUndefined();
    expect([...takes[0].samples, ...takes[1].samples]).toEqual(Array.from({ length: 2548 }, (_, i) => i));
  });

  it('begins the first take where the loop began: silence until the microphone opened, and nothing from before', () => {
    const from = (start: number | null, first: number): Take => {
      const out: Take[] = [];
      const takes = new BrowserTakes(RATE, (take) => out.push(take), () => start);
      takes.add(block(first, 4));
      takes.add(block(first + 4, 4));
      takes.end();
      return out[0];
    };
    expect([...from(1000, 1003).samples]).toEqual([0, 0, 0, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect([...from(1006, 1000).samples]).toEqual([6, 7]);
    expect([...from(null, 1003).samples]).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('knows what never arrived, and does not count what the loop played before the microphone was open', () => {
    const heard = (...frames: number[]) => {
      const takes = new BrowserTakes(RATE, () => undefined, () => 1000);
      for (const frame of frames) takes.add(block(frame, 4));
      takes.end();
      return takes.gap;
    };
    expect(heard(1010, 1014, 1018)).toBeNull();
    expect(heard(1010, 1014, 1012)).toBeNull();
    expect(heard(1010, 1020)).toEqual({ lostFrames: 6, lostAtFrame: 14 });
    expect(heard(1010, 1020, 1024, 1030)).toEqual({ lostFrames: 8, lostAtFrame: 14, lostCount: 2 });
  });

  it('names every frame right, although a time in nanoseconds is seldom a whole number', () => {
    const wrong = Array.from({ length: 2000 }, (_, i) => i + 1).filter((length) =>
      record((t) => { t.add(block(1000, 2048)); t.cutAt(ns(1000 + length)); })[0]?.end !== length);
    expect(wrong).toEqual([]);
  });

  it('closes a take at once when the loop wraps on the last frame that arrived', () => {
    const takes = record((t) => { t.add(block(1000, 100)); t.cutAt(ns(1100)); t.end(); });
    expect(takes.map(({ start, end, boundaryNs }) => [start, end, boundaryNs !== undefined])).toEqual([[0, 100, true]]);
  });

  it('waits for the sound of a cut that has not arrived, and makes two cuts in one late block', () => {
    const takes = record((t) => {
      t.add(block(1000, 100));
      t.cutAt(ns(1200));
      t.cutAt(ns(1300));
      expect(t).toBeDefined();
      t.add(block(1100, 400));
      t.end();
    });
    expect(takes.map(({ start, end }) => [start, end])).toEqual([[0, 200], [200, 300], [300, 500]]);
    expect(takes[1].samples[0]).toBe(200);
  });

  it('drops a cut that Stop came before, one said twice, and one before the recording', () => {
    const takes = record((t) => {
      t.cutAt(ns(500));
      t.add(block(1000, 200));
      t.cutAt(ns(900));
      t.cutAt(ns(1100));
      t.cutAt(ns(1100));
      t.cutAt(ns(9000));
      t.end();
    });
    expect(takes.map(({ start, end }) => [start, end])).toEqual([[0, 100], [100, 200]]);
    expect(takes[1].boundaryNs).toBeUndefined();
  });

  it('fills frames that never came with silence, so later sound keeps its place', () => {
    const [take] = record((t) => {
      t.add(block(1000, 10));
      t.add(block(1030, 10));
      t.end();
    });
    expect(take.samples.length).toBe(40);
    expect([...take.samples.subarray(10, 30)].every((s) => s === 0)).toBe(true);
    expect(take.samples[30]).toBe(30);
  });

  it('gives no take for a recording without sound', () => {
    expect(record((t) => t.end())).toEqual([]);
  });

  it('writes a WAV that says what it holds', () => {
    const bytes = takeWav(Int16Array.from([0, 1, -1, 32767, -32768]), 44100);
    const view = new DataView(bytes.buffer);
    expect(String.fromCharCode(...bytes.slice(0, 4), ...bytes.slice(8, 16), ...bytes.slice(36, 40))).toBe('RIFFWAVEfmt data');
    expect([view.getUint32(28, true), view.getUint16(32, true)]).toEqual([88200, 2]);
    expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true), view.getUint32(40, true)]).toEqual([1, 44100, 16, 10]);
    expect([0, 1, 2, 3, 4].map((i) => view.getInt16(44 + i * 2, true))).toEqual([0, 1, -1, 32767, -32768]);
    expect(view.getUint32(4, true)).toBe(bytes.length - 8);
  });
});
