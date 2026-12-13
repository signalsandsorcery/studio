/**
 * @jest-environment node
 *
 * The legacy engine's Dry/Wet around a plugin (S-110, engine S-109): the recipe
 * digest reproduces the engine's `fullDigest` (json-rpc-reference's own
 * vector), comparisons are to 1 ppm (float32 read-backs), absent = defaults.
 */
import { createHash } from 'crypto';

import {
  DEFAULT_HOST_MIX,
  hostMixOf,
  isPluginHostMix,
  pluginRecipeDigest,
  ppm,
  sameHostMix,
  sameRecipe,
} from '../plugin-host-mix';

describe('pluginRecipeDigest = the engine\'s fullDigest', () => {
  it('matches json-rpc-reference\'s vector: an empty chunk with the defaults', () => {
    const digest = pluginRecipeDigest('', null);
    expect(digest.startsWith('625a69d0')).toBe(true);
    expect(digest.endsWith('a321')).toBe(true);
    expect(pluginRecipeDigest('', DEFAULT_HOST_MIX)).toBe(digest);
  });

  it('is sha256(sha256(bytes) + "|dry:<ppm>;wet:<ppm>") over the DECODED state', () => {
    const state = Buffer.from('a plugin chunk').toString('base64');
    const raw = createHash('sha256').update('a plugin chunk').digest('hex');
    const expected = createHash('sha256').update(`${raw}|dry:300000;wet:400000`).digest('hex');
    expect(pluginRecipeDigest(state, { dry: 0.3, wet: 0.4 })).toBe(expected);
    // float32 read-back of 0.3 is still 300000 ppm
    expect(pluginRecipeDigest(state, { dry: Math.fround(0.3), wet: Math.fround(0.4) })).toBe(expected);
  });
});

describe('comparisons', () => {
  it('to 1 ppm, absent = the legacy engine\'s defaults (dry 0, wet 1)', () => {
    expect(ppm(Math.fround(0.3))).toBe(300000);
    expect(sameHostMix({ dry: 0.3, wet: 0.4 }, { dry: Math.fround(0.3), wet: Math.fround(0.4) })).toBe(true);
    expect(sameHostMix(null, { dry: 0, wet: 1 })).toBe(true);
    expect(sameHostMix(undefined, { dry: 0.1, wet: 1 })).toBe(false);
    expect(sameRecipe({ rawState: 'A', host: null }, { rawState: 'A', host: DEFAULT_HOST_MIX })).toBe(true);
    expect(sameRecipe({ rawState: 'A', host: null }, { rawState: 'A', host: { dry: 0.5, wet: 1 } })).toBe(false); // a Dry/Wet-only change counts
    expect(sameRecipe({ rawState: 'A', host: null }, { rawState: 'B', host: null })).toBe(false);
  });

  it('accepts only 0..1 numbers', () => {
    expect(isPluginHostMix({ dry: 0, wet: 1 })).toBe(true);
    expect(isPluginHostMix({ dry: -0.1, wet: 1 })).toBe(false);
    expect(isPluginHostMix({ dry: 0.2 })).toBe(false);
    expect(hostMixOf({ dry: 0.2, wet: 2 })).toBeNull();
    expect(hostMixOf({ dry: 0.2, wet: 0.9, extra: 1 })).toEqual({ dry: 0.2, wet: 0.9 });
  });
});
