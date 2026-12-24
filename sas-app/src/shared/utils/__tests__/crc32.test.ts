import { describe, expect, it } from '@jest/globals';
import { crc32 } from '../crc32';

describe('crc32 (shared IEEE 802.3 checksum)', () => {
  it('matches standard test vectors', () => {
    const enc = new TextEncoder();
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(enc.encode('6789'), crc32(enc.encode('12345')))).toBe(0xcbf43926);
    expect(crc32(enc.encode('signals-and-sorcery'))).toBe(crc32(enc.encode('signals-and-sorcery')));
  });

  it('always returns an unsigned 32-bit integer', () => {
    const buf = new Uint8Array([0xff, 0x00, 0xaa, 0x55]);
    const val = crc32(buf);
    expect(Number.isInteger(val)).toBe(true);
    expect(val).toBeGreaterThanOrEqual(0);
    expect(val).toBeLessThanOrEqual(0xffffffff);
  });
});
