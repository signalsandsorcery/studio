import { isAuthRelatedError } from '../auth-error';

describe('isAuthRelatedError', () => {
  it.each([
    'Authentication expired. Please log in again.',
    'Session expired. Please log in again.',
    'Please log in to use AI features.',
    'Not logged in. Please log in to use AI features.',
    'Your session has expired. Please sign in again.',
    'MIDI generation requires login. Please log in to use AI features.',
  ])('returns true for auth error: "%s"', (msg: string) => {
    expect(isAuthRelatedError(msg)).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isAuthRelatedError('AUTHENTICATION EXPIRED')).toBe(true);
    expect(isAuthRelatedError('Please Log In')).toBe(true);
  });

  it.each([
    'Network error',
    'LLM generation failed',
    'Token limit exceeded',
    'MIDI generation failed',
    'Request failed: 500 - Internal Server Error',
    '',
  ])('returns false for non-auth error: "%s"', (msg: string) => {
    expect(isAuthRelatedError(msg)).toBe(false);
  });
});
