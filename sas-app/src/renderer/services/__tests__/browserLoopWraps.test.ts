import { passStart, wrapsBetween, type TempoStretch } from '../browserLoopWraps';

const steady: TempoStretch = { at: 10, beat: 0, bpm: 120, from: 10, to: Infinity };

describe('the times a loop began again', () => {
  it('come from the tempo, however late or seldom somebody asks', () => {
    // Eight beats at 120 are four seconds.
    expect(wrapsBetween([steady], 8, 10, 13.9)).toEqual([]);
    expect(wrapsBetween([steady], 8, 13.9, 14.03)).toEqual([{ loop: 1, at: 14 }]);
    expect(wrapsBetween([steady], 8, 10, 23)).toEqual([{ loop: 1, at: 14 }, { loop: 2, at: 18 }, { loop: 3, at: 22 }]);
  });

  it('are told once: the end of one question is the start of the next', () => {
    const asked = [10, 12, 14, 14.05, 18, 20].slice(1).flatMap((now, i) => wrapsBetween([steady], 8, [10, 12, 14, 14.05, 18][i], now));
    expect(asked.map((w) => w.loop)).toEqual([1, 2]);
  });

  it('follow a tempo change from the moment it is heard', () => {
    // Four beats are heard at 120, then the rest of the loop at 60.
    const changed: TempoStretch[] = [{ ...steady, to: 12 }, { at: 12, beat: 4, bpm: 60, from: 12, to: Infinity }];
    expect(wrapsBetween(changed, 8, 10, 25)).toEqual([{ loop: 1, at: 16 }, { loop: 2, at: 24 }]);
  });

  it('do not exist before playback was started or moved', () => {
    expect(wrapsBetween([{ at: 10, beat: 20, bpm: 120, from: 10, to: Infinity }], 8, 0, 10.5)).toEqual([]);
    expect(wrapsBetween([steady], 0, 10, 20)).toEqual([]);
  });

  it('tell when the pass that plays began, also across a tempo change and before the first', () => {
    expect(passStart([steady], 8, steady.at + 9)).toBeCloseTo(steady.at + 8);
    expect(passStart([steady], 8, steady.at - 0.01)).toBeCloseTo(steady.at);
    const changed: TempoStretch[] = [{ ...steady, to: 12 }, { at: 12, beat: 4, bpm: 60, from: 12, to: Infinity }];
    expect(passStart(changed, 8, 11)).toBe(10);
    expect(passStart(changed, 8, 17)).toBe(16);
    expect(passStart([], 8, 1)).toBeNull();
  });
});
