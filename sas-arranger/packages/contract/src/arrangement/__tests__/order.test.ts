/** Fractional order keys (plan §1.3): one key change per reorder, deterministic merges. */
import { describe, expect, it } from 'vitest';

import {
  compareInstances,
  isValidOrderKey,
  keyBetween,
  keyForIndex,
  keysBetween,
  orderedInstances,
} from '../order';
import type { Instance, InstanceId, VariantId } from '../types';
import { rng } from './helpers';

const inst = (id: string, orderKey: string): Instance => ({
  id: id as InstanceId,
  orderKey,
  variantId: 'v' as VariantId,
});

function docOf(...list: Instance[]) {
  return { instances: Object.fromEntries(list.map((i) => [i.id, i])) as Record<InstanceId, Instance> };
}

describe('keyBetween / keysBetween', () => {
  it('produces the canonical fractional-indexing keys', () => {
    expect(keyBetween(null, null)).toBe('a0');
    expect(keyBetween('a0', null)).toBe('a1');
    expect(keyBetween(null, 'a0')).toBe('Zz');
    expect(keyBetween('a0', 'a1')).toBe('a0V');
    expect(keyBetween('a0V', 'a1')).toBe('a0l');
    expect(keyBetween('Zz', 'a0')).toBe('ZzV');
    expect(keyBetween('az', null)).toBe('b00');
    expect(keysBetween(null, null, 3)).toEqual(['a0', 'a1', 'a2']);
    expect(keysBetween('a0', 'a1', 3)).toEqual(['a0G', 'a0V', 'a0l']);
    expect(keysBetween(null, 'a0', 2)).toEqual(['Zy', 'Zz']);
    expect(keysBetween('a0', 'a1', 0)).toEqual([]);
  });

  it('rejects inverted, equal or malformed neighbours', () => {
    expect(() => keyBetween('a1', 'a0')).toThrow(RangeError);
    expect(() => keyBetween('a1', 'a1')).toThrow(RangeError);
    expect(() => keyBetween('a10', null)).toThrow(RangeError); // trailing zero
    expect(() => keyBetween('!', null)).toThrow(RangeError);
    expect(() => keysBetween('a0', 'a1', -1)).toThrow(RangeError);
    expect([isValidOrderKey('a0'), isValidOrderKey('a0V'), isValidOrderKey('a'), isValidOrderKey(''), isValidOrderKey('a10'), isValidOrderKey(7)]).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it('stays strictly ordered and valid under 3000 random inserts', () => {
    const random = rng(7);
    const keys: string[] = [];
    for (let n = 0; n < 3000; n++) {
      const at = Math.floor(random() * (keys.length + 1));
      const key = keyBetween(at > 0 ? keys[at - 1] : null, at < keys.length ? keys[at] : null);
      expect(isValidOrderKey(key)).toBe(true);
      keys.splice(at, 0, key);
    }
    for (let i = 1; i < keys.length; i++) expect(keys[i - 1] < keys[i]).toBe(true);
  });

  it('keysBetween spreads n keys strictly between its bounds', () => {
    const keys = keysBetween('a0', 'a1', 50);
    expect(keys).toHaveLength(50);
    expect(['a0', ...keys, 'a1'].every((k, i, all) => i === 0 || all[i - 1] < k)).toBe(true);
  });
});

describe('timeline order', () => {
  it('sorts by key with a code-unit compare, then by id when two concurrent inserts collide', () => {
    const doc = docOf(inst('z', 'a1'), inst('b', 'a0V'), inst('a', 'a1'), inst('c', 'Zz'));
    expect(orderedInstances(doc).map((i) => i.id)).toEqual(['c', 'b', 'a', 'z']);
    expect(compareInstances(inst('a', 'a1'), inst('b', 'a1'))).toBeLessThan(0);
    // 'Z' < 'a' in code units even though localeCompare says otherwise.
    expect(compareInstances(inst('x', 'Zz'), inst('y', 'a0'))).toBeLessThan(0);
  });

  it('keyForIndex places between neighbours, at either end, and ignores the moving instance', () => {
    const doc = docOf(inst('p', 'a0'), inst('q', 'a1'), inst('r', 'a2'));
    expect(keyForIndex(doc, 0)).toEqual({ orderKey: 'Zz', respace: [] });
    expect(keyForIndex(doc, 1)).toEqual({ orderKey: 'a0V', respace: [] });
    expect(keyForIndex(doc, 3)).toEqual({ orderKey: 'a3', respace: [] });
    expect(keyForIndex(doc, 99).orderKey).toBe('a3');
    // Moving r to the front: r's own key is not a neighbour.
    expect(keyForIndex(doc, 0, { exclude: 'r' as InstanceId }).orderKey).toBe('Zz');
    expect(keyForIndex(doc, 2, { exclude: 'p' as InstanceId }).orderKey).toBe('a3');
  });

  it('keyForIndex respaces a colliding group (same order) before placing inside it', () => {
    // Desktop and phone both inserted after 'a0' and minted 'a1'.
    const doc = docOf(inst('p', 'a0'), inst('y', 'a1'), inst('x', 'a1'), inst('z', 'a1'), inst('r', 'a2'));
    const { orderKey, respace } = keyForIndex(doc, 2); // between x and y? order is p, x, y, z, r
    expect(orderedInstances(doc).map((i) => i.id)).toEqual(['p', 'x', 'y', 'z', 'r']);
    expect(respace.map((m) => m.instanceId)).toEqual(['x', 'y', 'z']);
    const moved = Object.fromEntries(respace.map((m) => [m.instanceId, m.orderKey]));
    expect('a0' < moved.x && moved.x < moved.y && moved.y < moved.z && moved.z < 'a2').toBe(true);
    expect(moved.x < orderKey && orderKey < moved.y).toBe(true);
  });
});
