/** Gateway refusal bodies as S-075 sends them, read into what the pages show. */
import { describe, expect, it } from 'vitest';

import { gatewayErrorOf, parsedDetail, readableDetail } from '../gatewayError';
import { sharedMixFailure } from '../shareLink';

describe('gateway refusal bodies', () => {
  it("the public share's 404 is the FastAPI envelope: the visitor hears the link is off", () => {
    const error = gatewayErrorOf(404, '{"detail": {"error": "share_not_found"}}');
    expect([error.status, error.message, error.detail]).toEqual([404, 'share_not_found', { error: 'share_not_found' }]);
    expect(sharedMixFailure(error).kind).toBe('gone');
  });

  it("the rate limit's 429 is slowapi's own body: a retry, never 'turned off'", () => {
    const error = gatewayErrorOf(429, '{"error": "Rate limit exceeded: 30 per 1 minute"}');
    expect([error.message, error.detail]).toEqual(['Rate limit exceeded: 30 per 1 minute', null]);
    expect(sharedMixFailure(error)).toEqual({ kind: 'retry', text: expect.stringMatching(/a lot of plays/) });
  });

  it('prefers a human message, then the error code; plain text passes through', () => {
    expect(readableDetail('{"detail": {"error": "share_links_unconfigured", "message": "Share links are not configured on this server."}}')).toBe(
      'Share links are not configured on this server.'
    );
    expect(readableDetail('{"detail": "Not Found"}')).toBe('Not Found');
    expect(readableDetail('Bad Gateway')).toBe('Bad Gateway');
    expect(parsedDetail('{"detail": {"error": "stale_head", "ops_since": null}}')).toEqual({ error: 'stale_head', ops_since: null });
    expect(parsedDetail('<html>')).toBeNull();
  });
});
