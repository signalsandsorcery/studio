import { describe, it, expect } from '@jest/globals';
import {
  UNSAFE_OBJECT_KEYS,
  hasOwnKey,
  isPlainRecord,
  isSafeObjectKey,
} from '../safe-object-keys';

describe('safe-object-keys shared helpers', () => {
  it('rejects prototype-pollution keys and empty/non-string keys', () => {
    expect(UNSAFE_OBJECT_KEYS.has('__proto__')).toBe(true);
    expect(isSafeObjectKey('__proto__')).toBe(false);
    expect(isSafeObjectKey('constructor')).toBe(false);
    expect(isSafeObjectKey('prototype')).toBe(false);
    expect(isSafeObjectKey('')).toBe(false);
    expect(isSafeObjectKey(null)).toBe(false);
    expect(isSafeObjectKey('scene-1')).toBe(true);
  });

  it('validates plain records and own properties safely', () => {
    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord('str')).toBe(false);

    const obj = { foo: 42 };
    expect(hasOwnKey(obj, 'foo')).toBe(true);
    expect(hasOwnKey(obj, 'toString')).toBe(false);
  });
});
