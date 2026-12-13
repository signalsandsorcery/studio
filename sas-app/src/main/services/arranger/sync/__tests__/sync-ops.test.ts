/**
 * @jest-environment node
 *
 * docHash (the export sidecar's document stamp): SHA-256 of the canonical JSON, so key order never changes it.
 */
import { createHash } from 'crypto';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { docHash } from '../sync-ops';

describe('docHash', () => {
  it('is the SHA-256 hex of the canonical JSON: sorted keys, no whitespace', () => {
    const doc = { b: 1, a: { d: 2, c: [3] } } as unknown as ArrangementDoc;
    expect(docHash(doc)).toBe(createHash('sha256').update('{"a":{"c":[3],"d":2},"b":1}', 'utf8').digest('hex'));
  });

  it('key order never changes it; a value change does', () => {
    const one = { x: 1, y: 2 } as unknown as ArrangementDoc;
    const two = { y: 2, x: 1 } as unknown as ArrangementDoc;
    expect(docHash(one)).toBe(docHash(two));
    expect(docHash({ x: 1, y: 3 } as unknown as ArrangementDoc)).not.toBe(docHash(one));
  });
});
