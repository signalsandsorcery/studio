import { INTENSITY_BANDS, intensityBandGain } from '../intensity-band';

describe('intensity-band', () => {
  it('keeps bed active everywhere and peak inactive at 0 / active at 1', () => {
    expect(intensityBandGain(0, INTENSITY_BANDS.bed)).toBe(1);
    expect(intensityBandGain(0.5, INTENSITY_BANDS.bed)).toBe(1);
    expect(intensityBandGain(1, INTENSITY_BANDS.bed)).toBe(1);

    expect(intensityBandGain(0, INTENSITY_BANDS.peak)).toBe(0);
    expect(intensityBandGain(1, INTENSITY_BANDS.peak)).toBe(1);
  });

  it('fades monotonically across cosine fade edges', () => {
    const band = { min: 0.5, max: 0.7, fadeWidth: 0.2 };
    expect(intensityBandGain(0.3, band)).toBeCloseTo(0, 6);
    const g35 = intensityBandGain(0.35, band);
    const g40 = intensityBandGain(0.4, band);
    const g45 = intensityBandGain(0.45, band);
    expect(g35).toBeGreaterThan(0);
    expect(g40).toBeCloseTo(0.5, 6);
    expect(g45).toBeGreaterThan(g40);
    expect(g45).toBeLessThan(1);
    expect(intensityBandGain(0.5, band)).toBe(1);
    expect(intensityBandGain(0.6, band)).toBe(1);
    expect(intensityBandGain(0.7, band)).toBe(1);
    expect(intensityBandGain(0.8, band)).toBeCloseTo(0.5, 6);
    expect(intensityBandGain(0.9, band)).toBeCloseTo(0, 6);
  });

  it('clamps out-of-range intensity and handles non-finite inputs', () => {
    expect(intensityBandGain(-2, INTENSITY_BANDS.low)).toBe(1);
    expect(intensityBandGain(2, INTENSITY_BANDS.peak)).toBe(1);
    expect(intensityBandGain(Number.NaN, INTENSITY_BANDS.mid)).toBe(0);
  });
});
