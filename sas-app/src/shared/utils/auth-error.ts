/**
 * Detect auth-related error messages so callers can avoid showing
 * duplicate toasts (the centralized "Session Expired" toast in App.tsx
 * already covers these).
 */

const AUTH_ERROR_PATTERNS: string[] = [
  'authentication expired',
  'session expired',
  'please log in',
  'please sign in',
  'not logged in',
];

export function isAuthRelatedError(message: string): boolean {
  const lower = message.toLowerCase();
  return AUTH_ERROR_PATTERNS.some((pattern: string): boolean => lower.includes(pattern));
}
