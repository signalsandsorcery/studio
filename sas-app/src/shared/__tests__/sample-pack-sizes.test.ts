/** Every size a pack offers is one that can be downloaded: a size of 0 means it was never published. */
import { DRUM_PACK, getPackById } from '../constants/sample-packs';

describe('the sizes a sample pack offers', () => {
  it.each(['sas-drum-pack', 'sas-instrument-pack'])('%s offers only published sizes', (id) => {
    const variants = Object.entries(getPackById(id)?.variants ?? {});
    expect(variants.length).toBeGreaterThan(0);
    for (const [name, v] of variants) expect({ name, published: (v?.sizeBytes ?? 0) > 0 }).toEqual({ name, published: true });
  });
  it('the drum pack has one size', () => {
    expect(Object.keys(DRUM_PACK.variants ?? {})).toEqual(['large']);
  });
});
