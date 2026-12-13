/**
 * @jest-environment node
 *
 * S-639 B4 NIT: the Limiter / Safety preset (fx-presets.ts) the core's applyManagedFxPreset sets by parameter name,
 * pinned against the core compressor's parameter ranges (sas-engine-core ADR 0006 D22: Threshold [0.01, 1] as a gain,
 * Ratio [0, 0.95], Attack [0.3, 200] ms, Release [10, 300] ms, Output gain [-10, 24], Sidechain gain [-24, 24]). The
 * core clamps a set into range (plugins.rs set_parameter), so a value outside would silently land elsewhere.
 */
import { describe, it, expect } from '@jest/globals';
import { FX_PRESET_CONFIGS } from '../../../shared/constants/fx-presets';

const CORE_COMPRESSOR_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  Threshold: [0.01, 1],
  Ratio: [0, 0.95],
  Attack: [0.3, 200],
  Release: [10, 300],
  'Output gain': [-10, 24],
  'Sidechain gain': [-24, 24],
};

describe('Limiter / Safety against the core compressor', () => {
  const preset = FX_PRESET_CONFIGS.compressor.presets.find((p) => p.name === 'Limiter / Safety');

  it('every value the core will set is inside its parameter range', () => {
    expect(preset).toBeDefined();
    const set = Object.entries(preset!.params).filter(([name]) => name in CORE_COMPRESSOR_RANGES);
    expect(set.map(([n]) => n)).toEqual(['Threshold', 'Ratio', 'Attack', 'Release']);
    for (const [name, value] of set) {
      const [lo, hi] = CORE_COMPRESSOR_RANGES[name]!;
      expect([name, value >= lo && value <= hi]).toEqual([name, true]);
    }
  });

  it('"Output" is not a compressor parameter name, so it is skipped (as the legacy name lookup skipped it)', () => {
    expect(Object.keys(preset!.params)).toContain('Output');
    expect('Output' in CORE_COMPRESSOR_RANGES).toBe(false);
  });
});
