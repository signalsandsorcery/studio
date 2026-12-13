/**
 * The timbre-graph panel arms a brickwall limiter on every one of its Surge
 * tracks, because its dial can walk a patch into self-oscillation — two
 * patches "started screaming" in live play and hurt the user (2026-08-03).
 *
 * `host.setTrackFxPreset(trackId, category, presetIndex)` addresses presets by
 * INDEX, resolved against THIS file. The SDK ships its own copy of the preset
 * table which has already drifted (a differently-tuned `Safety Net`), so the
 * index a panel passes is only correct as long as the host-side ordering
 * holds. This test pins that contract: reordering COMPRESSOR_PRESETS without
 * updating the panel would silently arm the wrong processor.
 */

import { describe, it, expect } from '@jest/globals';
import { FX_PRESET_CONFIGS } from '../../../shared/constants/fx-presets';

/** Must match LIMITER_PRESET_INDEX in sas-timbre-graph's adapter. */
const LIMITER_PRESET_INDEX = 4;

describe('compressor limiter preset contract', () => {
  const presets = FX_PRESET_CONFIGS.compressor.presets;

  it('keeps the safety limiter at the index the timbre panel passes', () => {
    expect(presets[LIMITER_PRESET_INDEX]?.name).toBe('Limiter / Safety');
  });

  it('is actually a brickwall, not a tone compressor', () => {
    const p = presets[LIMITER_PRESET_INDEX].params as Record<string, number>;
    expect(p['Ratio']).toBeLessThanOrEqual(0.05);   // ~infinity:1
    expect(p['Attack']).toBeLessThanOrEqual(1);     // sub-millisecond
    expect(p['Threshold']).toBeGreaterThan(0.5);    // a ceiling, not gain-riding
  });

  it('is the only preset in the list that brickwalls', () => {
    const brickwalls = presets.filter(
      (x) => ((x.params as Record<string, number>)['Ratio'] ?? 1) <= 0.05,
    );
    expect(brickwalls).toHaveLength(1);
  });
});
