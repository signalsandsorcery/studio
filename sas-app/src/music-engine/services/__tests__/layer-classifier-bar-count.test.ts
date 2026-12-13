/**
 * Layer classifier — per-source-scene bar count.
 *
 * The classifier produces validForByBar keyed by stringified bar indices.
 * For a 2-bar source scene the keys must be {'1','2'}; for 8-bar
 * {'1'..'8'}; for 16-bar {'1'..'16'}. Default (no sourceBarCount) is 4 for back-compat.
 */

import { classifyLayer, NEUTRAL_WILDCARD } from '../layer-classifier';
import type { LayerClassifierInput } from '../layer-classifier';

const BARS = [2, 4, 8, 16] as const;

describe('classifyLayer — sourceBarCount parameterization', () => {
  describe.each(BARS)('sourceBarCount=%i', barCount => {
    it('neutral (drums) layer wildcards every bar', () => {
      const input: LayerClassifierInput = {
        layerId: 'kit',
        role: 'drums',
        sourceBarCount: barCount,
      };
      const result = classifyLayer(input);
      expect(result.classification).toBe('harmonic_neutral');

      const keys = Object.keys(result.validForByBar).sort(
        (a, b) => Number(a) - Number(b),
      );
      expect(keys).toEqual(
        Array.from({ length: barCount }, (_, i) => String(i + 1))
      );
      for (const k of keys) {
        expect(result.validForByBar[k]).toEqual([NEUTRAL_WILDCARD]);
      }
    });

    it('harmonic_unknown leaves every bar empty', () => {
      const input: LayerClassifierInput = {
        layerId: 'mystery',
        role: 'pad',                 // harmonic role, no content
        sourceBarCount: barCount,
      };
      const result = classifyLayer(input);
      expect(result.classification).toBe('harmonic_unknown');

      const keys = Object.keys(result.validForByBar).sort(
        (a, b) => Number(a) - Number(b),
      );
      expect(keys).toEqual(
        Array.from({ length: barCount }, (_, i) => String(i + 1))
      );
      for (const k of keys) {
        expect(result.validForByBar[k]).toEqual([]);
      }
    });

    it('typed-via-MIDI: validForByBar keys derive from input keys', () => {
      // Provide MIDI pitch classes for bars 1..barCount. The classifier
      // computes valid_for per bar from the pitch content; we just check
      // that the resulting key set covers what was provided.
      const midi: Record<string, Set<number>> = {};
      for (let i = 1; i <= barCount; i++) {
        midi[String(i)] = new Set([0, 4, 7]); // C major triad
      }
      const result = classifyLayer({
        layerId: 'piano',
        role: 'pad',
        sourceBarCount: barCount,
        midiPitchClassesByBar: midi,
      });
      expect(result.classification).toBe('harmonic_typed');
      const keys = Object.keys(result.validForByBar).sort(
        (a, b) => Number(a) - Number(b),
      );
      // Typed classifier emits keys for whatever bars were in the input.
      // For a fully populated input the count matches barCount.
      expect(keys.length).toBe(barCount);
    });
  });

  it('default (no sourceBarCount) emits 4 bar keys (back-compat)', () => {
    const result = classifyLayer({ layerId: 'k', role: 'drums' });
    expect(Object.keys(result.validForByBar).sort()).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
  });
});
