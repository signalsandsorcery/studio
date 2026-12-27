/**
 * Auth side-effects of the main app shell (must be a child of BindingProvider).
 *
 * S-609: the start-up profile check runs as soon as the workstation mounts, NOT once a project is bound.
 * It used to wait for `canOperate`, so on a first run (no project yet) the auth state stayed unchecked,
 * the signup gate stayed down and "Continue to sign in" landed on the Project Selector; the account
 * flow only appeared after a project was created. The check is local when there is no token
 * (`no_token`, no network), so the gate shows at once and the selector comes after sign-in.
 *
 * The focus refetch and the runtime auth-expired listener stay tied to an operational project: a fresh
 * install has no session to expire, and those paths raise a "Session Expired" toast.
 */
import { useEffect, useRef } from 'react';
import { useAppDispatch } from '../store/hooks';
import { fetchUserProfile, clearClerkUser } from '../store/slices/authSlice';
import { useBinding } from '../contexts/BindingContext';

export function AuthExpiryGuard(): null {
  const dispatch = useAppDispatch();
  const { canOperate } = useBinding();
  const hasChecked = useRef(false);
  const lastBlurAtRef = useRef<number>(0);

  // Start-up profile check: once, on mount (S-609: not gated on a bound project).
  useEffect(() => {
    if (hasChecked.current) return;
    hasChecked.current = true;
    // Refresh-aware profile sync. getUserProfile (main) proactively refreshes a near-expiry id_token
    // and silently retries once on a 401; a failure here does NOT clear the session —
    // fetchUserProfile.rejected deliberately preserves clerkUser. 'unreachable' never gates.
    dispatch(fetchUserProfile()).catch(() => {
      console.log('[AuthExpiryGuard] No Clerk session found');
    });
  }, [dispatch]);

  // Refresh user profile when window regains focus after >5 s away.
  // Catches the case where a user completes Clerk Billing checkout in the browser
  // and switches back — we need to pick up the new plan from the gateway.
  useEffect(() => {
    if (!canOperate) return;

    const MIN_AWAY_MS = 5000;

    const handleBlur = (): void => {
      lastBlurAtRef.current = Date.now();
    };
    const handleFocus = (): void => {
      if (lastBlurAtRef.current === 0) return;
      const awayMs = Date.now() - lastBlurAtRef.current;
      if (awayMs < MIN_AWAY_MS) return;
      console.log(`[AuthExpiryGuard] Window refocused after ${Math.round(awayMs / 1000)}s — refreshing user profile`);
      dispatch(fetchUserProfile()).catch(() => {
        // Not signed in or transient error — silent.
      });
    };

    const handleVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        lastBlurAtRef.current = Date.now();
      } else if (document.visibilityState === 'visible') {
        dispatch(fetchUserProfile()).catch(() => {
          // Not signed in or transient error — silent.
        });
      }
    };
    const handleClerkSessionReady = (): void => {
      dispatch(fetchUserProfile()).catch(() => {
        // Silent retry on Clerk session hydration / network recovery.
      });
    };

    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleClerkSessionReady);
    window.addEventListener('sas:clerk-session-ready', handleClerkSessionReady);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleClerkSessionReady);
      window.removeEventListener('sas:clerk-session-ready', handleClerkSessionReady);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [canOperate, dispatch]);

  // Runtime auth-expired listener — only active while project is operational
  useEffect(() => {
    if (!canOperate) return;
    if (!window.electronAPI?.gateway?.onAuthExpired) return;

    const cleanup = window.electronAPI.gateway.onAuthExpired(() => {
      console.log('[AuthExpiryGuard] Auth expired event received — clearing auth state');
      dispatch(clearClerkUser());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const toast = (window as any).toast;
      if (toast) {
        toast.error('Session Expired', 'Your session has expired. Please sign in again.', 8000);
      }
    });

    return cleanup;
  }, [canOperate, dispatch]);

  return null;
}

export default AuthExpiryGuard;
