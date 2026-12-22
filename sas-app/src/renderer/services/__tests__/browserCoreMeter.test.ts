// #682 item 04: the Web meter moves like Core's (cantrips ballistics). Expected values: sas-app-mgmt
// docs/handoff-scripts/682-mixerref-5e91d3/vectors.json 04_impulse_meter, and the cantrips constants.
import { describe, it, expect } from '@jest/globals';
import { CoreBallistics, coefficients } from '../browserCoreMeter';

const db = (x: number) => 20 * Math.log10(x);

describe('Core meter ballistics on Web', () => {
  it('falls 20 dB/s whether read ten times or once', () => {
    for (const reads of [10, 1]) {
      const m = new CoreBallistics(1);
      m.process([1], [1], coefficients(48000, 256));
      let r = m.process([0], [0], coefficients(48000, 0));
      for (let i = 0; i < reads; i++) r = m.process([0], [0], coefficients(48000, Math.round((0.5 / reads) * 48000)));
      expect(db(r.peak[0])).toBeCloseTo(-10, 3);
    }
  });

  it('matches the frozen Core impulse vector: RMS -41.6 dB after one 128-frame block at 48 kHz', () => {
    const m = new CoreBallistics(1);
    const r = m.process([1], [1 / 128], coefficients(48000, 128));
    expect(db(r.rms[0])).toBeCloseTo(-41.6, 1);
    expect(r.peak[0]).toBe(1);
    expect(r.clips).toBe(1);
  });

  it('holds the peak for 1.5 s, then follows the falling peak', () => {
    const m = new CoreBallistics(1);
    m.process([0.5], [0], coefficients(48000, 128));
    let r = m.process([0], [0], coefficients(48000, 71999));
    expect(r.hold[0]).toBe(0.5);
    r = m.process([0], [0], coefficients(48000, 1));
    expect(r.hold[0]).toBe(r.peak[0]);
  });
});
