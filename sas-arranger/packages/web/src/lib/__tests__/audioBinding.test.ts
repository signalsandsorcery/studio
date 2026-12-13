/**
 * Src-binding rules: a presigned-url rotation must NEVER rebind (that drops
 * the browser's media buffer mid-play); only a draft change or an expired
 * signature (media error + genuinely fresh url) may.
 */
import { describe, expect, it } from 'vitest';

import { bindingForDraft, rebindAfterError } from '../audioBinding';

describe('bindingForDraft', () => {
  it('keeps the SAME binding object across url rotations of one draft', () => {
    const first = bindingForDraft(null, 'draft-1', 'https://t/a?sig=1');
    const second = bindingForDraft(first, 'draft-1', 'https://t/a?sig=2');
    expect(second).toBe(first); // identity — React sees no src change
    expect(second.url).toBe('https://t/a?sig=1');
  });

  it('binds fresh when the draft changes', () => {
    const first = bindingForDraft(null, 'draft-1', 'https://t/a?sig=1');
    const second = bindingForDraft(first, 'draft-2', 'https://t/b?sig=9');
    expect(second).toEqual({ draftId: 'draft-2', url: 'https://t/b?sig=9' });
  });

  it('tolerates a not-yet-presigned url (undefined) without inventing one', () => {
    const binding = bindingForDraft(null, 'draft-1', undefined);
    expect(binding.url).toBeUndefined();
  });
});

describe('rebindAfterError', () => {
  const current = { draftId: 'draft-1', url: 'https://t/a?sig=expired' };

  it('swaps in a rotated url in place, same draft', () => {
    const fresh = rebindAfterError(current, 'https://t/a?sig=fresh');
    expect(fresh).toEqual({ draftId: 'draft-1', url: 'https://t/a?sig=fresh' });
  });

  it('returns null for the same url — a rebind to the dead url cannot help', () => {
    expect(rebindAfterError(current, 'https://t/a?sig=expired')).toBeNull();
  });

  it('returns null when no url is available yet', () => {
    expect(rebindAfterError(current, undefined)).toBeNull();
  });
});
