/**
 * Volume units: the database stored a SLIDER position (0-1, 0.75 = unity); the engine's `track.setVolume` takes dB.
 * S-591C removed the engine-load loaders this file used to guard at source level (the legacy load pass); the
 * conversion's own behaviour stays pinned here.
 */

import { describe, it, expect } from '@jest/globals';

import { dbToSlider, sliderToDb, SLIDER_UNITY } from '../../../shared/utils/volume-conversion';

describe('the unit bug this guards against', () => {
  it('a slider passed as dB is a real, audible error — not a rounding nit', () => {
    // What the buggy call did: hand 0.75 to an API expecting dB.
    const stored = SLIDER_UNITY;
    const correctDb = sliderToDb(stored);
    expect(correctDb).toBeCloseTo(0, 6);
    // The bug set +0.75 dB instead of 0 dB, and it compounded per reopen.
    expect(stored).not.toBeCloseTo(correctDb, 2);
  });

  it('round-trips slider → dB → slider so persisted levels are stable', () => {
    for (const slider of [0, 0.1, 0.25, SLIDER_UNITY, 0.9, 1]) {
      expect(dbToSlider(sliderToDb(slider))).toBeCloseTo(slider, 6);
    }
  });
});
