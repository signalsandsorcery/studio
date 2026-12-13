/**
 * S-254 (S-256 §2): adoption re-pushed every track's DB volume on every scene switch — 1,142 of 1,159
 * engine sets were no-ops (`was == now` in dB). It compared the engine track list's `volume`, which is
 * The legacy engine's fader position (getSliderPos), with the UI slider: at unity, 0.7408 vs 0.75. Compared
 * in dB now.
 */
import { engineFaderPositionToDb, engineVolumeMatchesSlider, sliderToDb } from '../volume-conversion';

/** The fader position the engine reports after a set of `db` (inverse of volumeFaderPositionToDB). */
const positionOf = (db: number): number => Math.exp((db - 6) / 20);

describe('engineVolumeMatchesSlider', () => {
  it('unity: the engine reports 0.7408 for the UI slider 0.75 — the SAME volume (the old check said differ)', () => {
    const pos = positionOf(sliderToDb(0.75));
    expect(pos).toBeCloseTo(0.7408, 4);
    expect(Math.abs(pos - 0.75) > 0.001).toBe(true); // the old comparison: a push every adopt
    expect(engineVolumeMatchesSlider(pos, 0.75)).toBe(true);
  });

  it.each([0.1, 0.3, 0.5, 0.6, 0.9, 1])('slider %p round-trips through the engine as equal', (slider: number) => {
    expect(engineVolumeMatchesSlider(positionOf(sliderToDb(slider)), slider)).toBe(true);
  });

  it('a real difference is a difference (the push still happens)', () => {
    expect(engineVolumeMatchesSlider(positionOf(sliderToDb(0.75)), 0.6)).toBe(false);
    expect(engineVolumeMatchesSlider(positionOf(-3), 0.75)).toBe(false);
  });

  it('silence: a 0 position and the slider floor are both the -60 dB clamp', () => {
    expect(engineFaderPositionToDb(0)).toBe(-100);
    expect(engineVolumeMatchesSlider(0, 0)).toBe(true);
    expect(engineVolumeMatchesSlider(0, 0.5)).toBe(false);
  });
});
