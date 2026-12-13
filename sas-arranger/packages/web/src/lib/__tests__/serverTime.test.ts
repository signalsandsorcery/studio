import { describe, expect, it } from 'vitest';

import { elapsedSecondsSince, parseServerTime } from '../serverTime';

describe('parseServerTime', () => {
  it('reads the gateway\'s naive utcnow() string as UTC', () => {
    expect(parseServerTime('2026-08-08T07:11:15.123456')).toBe(
      Date.parse('2026-08-08T07:11:15.123456Z')
    );
  });

  it('leaves an explicit zone alone', () => {
    expect(parseServerTime('2026-08-08T07:11:15Z')).toBe(Date.parse('2026-08-08T07:11:15Z'));
    expect(parseServerTime('2026-08-08T09:11:15+02:00')).toBe(
      Date.parse('2026-08-08T07:11:15Z')
    );
  });

  it('returns null for junk', () => {
    expect(parseServerTime(null)).toBeNull();
    expect(parseServerTime(undefined)).toBeNull();
    expect(parseServerTime('not a date')).toBeNull();
  });
});

describe('elapsedSecondsSince', () => {
  const started = '2026-08-08T07:00:00';
  const now = Date.parse('2026-08-08T07:02:30Z');

  it('counts forward from a UTC start', () => {
    expect(elapsedSecondsSince(started, now)).toBe(150);
  });

  it('clamps small clock skew to zero rather than showing negative time', () => {
    expect(elapsedSecondsSince('2026-08-08T07:02:40', now)).toBe(0);
  });

  it('gives up on implausible values instead of showing a wild number', () => {
    expect(elapsedSecondsSince('2026-08-08T09:00:00', now)).toBeNull(); // > 60s in the future
    expect(elapsedSecondsSince('2020-01-01T00:00:00', now)).toBeNull(); // > 24h ago
  });
});
