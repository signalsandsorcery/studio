/**
 * canonicalJson is the gateway's doc_hash input byte for byte: the expected
 * hash below was produced by Python's
 * json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False).
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import { canonicalJson } from '../canonical';
import type { Op } from '../types';
import { readJson } from './helpers';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

describe('canonicalJson', () => {
  it("hashes a real document exactly like the gateway (Python json.dumps sort_keys, ensure_ascii=False)", () => {
    const doc = applyOps(null, readJson<Op[]>('literal/guest-run/ops.json')).doc!;
    const named = { ...doc, name: 'Guest run · ünïcode ✓' };
    const text = canonicalJson(named);
    expect(text.length).toBe(1092);
    expect(sha256(text)).toBe('4598c441c207525ae9a119a52b3dc03a038a7a01375fa5ddf4307b5b1592be05');
  });

  it('sorts keys at every depth, drops undefined, keeps arrays in order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: undefined, x: 'é' }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":"é","z":1}]},"b":1}');
    expect(canonicalJson([undefined, 2.5, 'x'])).toBe('[null,2.5,"x"]');
    expect(canonicalJson(undefined)).toBe('null');
  });

  it('does not depend on insertion order', () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
});
