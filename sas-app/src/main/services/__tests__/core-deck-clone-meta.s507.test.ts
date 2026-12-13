/**
 * S-507 (D-378, engine bfc3c6f): `app.sasDeckClone` is core-reserved meta (the app never writes or clears it), and
 * the core's `deckClonesNotStripped` notice has its words. Pure.
 */

import { CORE_RESERVED_META_KEYS, isCoreReservedMetaKey, metaPatchIntent } from '../core-meta';
import { noticeBanner } from '../core-project-notices';

const SCENE = '11111111-1111-4111-8111-111111111111';

describe('S-507 app.sasDeckClone is core-reserved', () => {
  it('is listed', () => {
    expect(CORE_RESERVED_META_KEYS).toContain('app.sasDeckClone');
    expect(isCoreReservedMetaKey('app.sasDeckClone')).toBe(true);
    expect(isCoreReservedMetaKey('app.genre')).toBe(false);
  });

  it('the app never writes it', () => {
    const r = metaPatchIntent({ kind: 'scene', id: SCENE }, { 'app.sasDeckClone': '22222222-2222-4222-8222-222222222222' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.pointer).toBe('/set/app.sasDeckClone');
  });

  it('the app never clears it (null, or remove)', () => {
    expect(metaPatchIntent({ kind: 'scene', id: SCENE }, { 'app.sasDeckClone': null }).ok).toBe(false);
    const r = metaPatchIntent({ kind: 'scene', id: SCENE }, {}, ['app.sasDeckClone']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.pointer).toBe('/remove');
  });

  it('other keys of the same patch path are unaffected', () => {
    const r = metaPatchIntent({ kind: 'scene', id: SCENE }, { 'app.genre': 'house' });
    expect(r.ok).toBe(true);
  });
});

describe("S-507 the core's deckClonesNotStripped notice", () => {
  it('is worded for the user', () => {
    const b = noticeBanner({ kind: 'deckClonesNotStripped', sceneIds: [SCENE], why: 'arrangementUses' });
    expect(b).not.toBeNull();
    expect(b?.message).toBe('Some performance-deck copies were kept because an arrangement uses them.');
    expect(b?.sticky).toBe(false);
  });
});
