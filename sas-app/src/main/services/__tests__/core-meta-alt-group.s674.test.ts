/**
 * S-674 (core part A 30c2cad4 + cfab5d65, `CORE_RESERVED_REMOVABLE`): `app.altGroup` is core-reserved. The app refuses
 * every set of it client-side, a null set included, as the core does; only a meta.patch `remove` entry passes (the
 * headless cleanup of an old value). Aligned with S-639 B7. Pure.
 */

import { CORE_RESERVED_META_KEYS, CORE_RESERVED_REMOVABLE_META_KEYS, isCoreReservedMetaKey, META_REGISTRY, metaPatchIntent } from '../core-meta';

const TRACK = '11111111-1111-4111-8111-111111111111';

describe('S-674 app.altGroup is core-reserved', () => {
  it('is listed, and the registry no longer offers it', () => {
    expect(CORE_RESERVED_META_KEYS).toContain('app.altGroup');
    expect(isCoreReservedMetaKey('app.altGroup')).toBe(true);
    expect(Object.values(META_REGISTRY.track)).not.toContain('app.altGroup');
  });

  it('every set is refused, a null set included (removal is a remove entry only)', () => {
    for (const v of ['22222222-2222-4222-8222-222222222222', { id: 'g', order: 0 }, true, null]) {
      const r = metaPatchIntent({ kind: 'track', id: TRACK }, { 'app.altGroup': v });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.pointer).toBe('/set/app.altGroup');
        expect(r.error).toMatch(/written by the engine only/);
      }
    }
  });

  it('a remove entry passes: the cleanup of an old value', () => {
    expect(CORE_RESERVED_REMOVABLE_META_KEYS).toEqual(['app.altGroup']);
    const r = metaPatchIntent({ kind: 'track', id: TRACK }, {}, ['app.altGroup']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.intent.params).toEqual({ target: { kind: 'track', id: TRACK }, set: {}, remove: ['app.altGroup'] });
  });

  it('the other reserved keys are still neither set nor removed', () => {
    expect(metaPatchIntent({ kind: 'track', id: TRACK }, {}, ['app.sasLaneDerived']).ok).toBe(false);
    expect(metaPatchIntent({ kind: 'track', id: TRACK }, { 'app.sasLaneDerived': null }).ok).toBe(false);
  });
});
