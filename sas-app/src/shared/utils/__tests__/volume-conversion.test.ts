import { sliderToDb, dbToSlider, SLIDER_UNITY, DB_MAX, DB_MIN } from '../volume-conversion';

describe('volume-conversion', () => {
  describe('sliderToDb', () => {
    it('maps slider 0 to DB_MIN (-60 dB)', () => {
      expect(sliderToDb(0)).toBe(DB_MIN);
    });

    it('maps slider 0.75 (SLIDER_UNITY) to 0 dB', () => {
      expect(sliderToDb(SLIDER_UNITY)).toBeCloseTo(0, 5);
    });

    it('maps slider 1.0 to +6 dB (DB_MAX)', () => {
      expect(sliderToDb(1.0)).toBeCloseTo(DB_MAX, 5);
    });

    it('maps intermediate values monotonically', () => {
      const values = [0.1, 0.25, 0.5, 0.75, 0.9, 1.0];
      for (let i = 1; i < values.length; i++) {
        expect(sliderToDb(values[i])).toBeGreaterThan(sliderToDb(values[i - 1]));
      }
    });

    it('clamps negative slider to DB_MIN', () => {
      expect(sliderToDb(-0.1)).toBe(DB_MIN);
    });

    it('never exceeds DB_MAX', () => {
      expect(sliderToDb(1.0)).toBeLessThanOrEqual(DB_MAX);
    });

    it('produces values below 0 dB for slider < 0.75', () => {
      expect(sliderToDb(0.5)).toBeLessThan(0);
      expect(sliderToDb(0.25)).toBeLessThan(0);
    });

    it('produces values above 0 dB for slider > 0.75', () => {
      expect(sliderToDb(0.8)).toBeGreaterThan(0);
      expect(sliderToDb(0.9)).toBeGreaterThan(0);
    });
  });

  describe('dbToSlider', () => {
    it('maps DB_MIN (-60 dB) to slider 0', () => {
      expect(dbToSlider(DB_MIN)).toBe(0);
    });

    it('maps 0 dB to SLIDER_UNITY (0.75)', () => {
      expect(dbToSlider(0)).toBeCloseTo(SLIDER_UNITY, 5);
    });

    it('maps +6 dB (DB_MAX) to slider 1.0', () => {
      expect(dbToSlider(DB_MAX)).toBe(1);
    });

    it('clamps values below DB_MIN to 0', () => {
      expect(dbToSlider(-100)).toBe(0);
    });

    it('clamps values above DB_MAX to 1', () => {
      expect(dbToSlider(12)).toBe(1);
    });
  });

  describe('round-trip consistency', () => {
    // Note: very small values (e.g. 0.01) clamp to DB_MIN and don't round-trip
    const testSliders = [0.1, 0.25, 0.5, 0.6, 0.75, 0.8, 0.9, 0.95, 1.0];

    it.each(testSliders)('sliderToDb → dbToSlider round-trips for slider=%f', (slider) => {
      const db = sliderToDb(slider);
      const recovered = dbToSlider(db);
      expect(recovered).toBeCloseTo(slider, 4);
    });

    const testDbs = [-50, -30, -12, -6, -3, 0, 3, 6];

    it.each(testDbs)('dbToSlider → sliderToDb round-trips for db=%f', (db) => {
      const slider = dbToSlider(db);
      const recovered = sliderToDb(slider);
      expect(recovered).toBeCloseTo(db, 4);
    });
  });

  describe('edge cases', () => {
    it('slider 0 round-trips through DB_MIN', () => {
      expect(dbToSlider(sliderToDb(0))).toBe(0);
    });

    it('very small slider values clamp to DB_MIN', () => {
      // A tiny slider value should produce something close to DB_MIN
      const db = sliderToDb(0.001);
      expect(db).toBe(DB_MIN);
    });
  });
});
