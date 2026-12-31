/**
 * authSlice tests — profileCheckFailure category threading and the signup
 * gate predicate.
 *
 * Regression guard for the launch lockout: an offline / gateway-down launch
 * rejects fetchUserProfile with category 'unreachable', and the gate must NOT
 * block on it (registered users were locked out of an otherwise-local app).
 */

import { describe, it, expect } from '@jest/globals';
import reducer, {
  fetchUserProfile,
  loginWithClerk,
  logoutFromClerk,
  clearClerkUser,
  shouldShowSignupGate,
  cancelLogin,
  lateSignInCallback,
  lateCallbackMessage,
  LOGIN_SUPERSEDED,
} from '../authSlice';
import type { GatewayUser } from '../../../services/api/gateway-client';

type AuthState = ReturnType<typeof reducer>;

const initial = (): AuthState => reducer(undefined, { type: '@@INIT' });

const someUser: GatewayUser = {
  id: 'u-1',
  email: 'user@example.com',
  plan: 'free',
  status: 'active',
} as GatewayUser;

describe('authSlice profileCheckFailure', () => {
  it('starts null with the profile unchecked', () => {
    const state = initial();
    expect(state.profileCheckFailure).toBeNull();
    expect(state.isProfileChecked).toBe(false);
  });

  it.each(['no_token', 'auth', 'unreachable'] as const)(
    'fetchUserProfile.rejected stores category %s and marks the check done',
    (category) => {
      const state = reducer(initial(), {
        type: fetchUserProfile.rejected.type,
        payload: { message: 'nope', category },
      });
      expect(state.profileCheckFailure).toBe(category);
      expect(state.isProfileChecked).toBe(true);
      expect(state.error).toBe('nope');
    }
  );

  it('fetchUserProfile.rejected without a payload defaults to unreachable', () => {
    const state = reducer(initial(), {
      type: fetchUserProfile.rejected.type,
      payload: undefined,
    });
    expect(state.profileCheckFailure).toBe('unreachable');
    expect(state.isProfileChecked).toBe(true);
  });

  it('fetchUserProfile.rejected does not call console.error on expected no_token, but logs console.error for auth/unreachable', () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const dbgSpy = jest.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      reducer(initial(), {
        type: fetchUserProfile.rejected.type,
        payload: { message: 'unauthenticated', category: 'no_token' },
      });
      expect(errSpy).not.toHaveBeenCalled();
      expect(dbgSpy).toHaveBeenCalledTimes(1);

      reducer(initial(), {
        type: fetchUserProfile.rejected.type,
        payload: { message: 'expired', category: 'auth' },
      });
      reducer(initial(), {
        type: fetchUserProfile.rejected.type,
        payload: { message: 'offline', category: 'unreachable' },
      });
      expect(errSpy).toHaveBeenCalledTimes(2);
    } finally {
      errSpy.mockRestore();
      dbgSpy.mockRestore();
    }
  });

  it('fetchUserProfile.rejected preserves an existing clerkUser (mid-session refetch)', () => {
    let state = reducer(initial(), {
      type: fetchUserProfile.fulfilled.type,
      payload: someUser,
    });
    state = reducer(state, {
      type: fetchUserProfile.rejected.type,
      payload: { message: 'offline', category: 'unreachable' },
    });
    expect(state.clerkUser).toEqual(someUser);
    expect(state.profileCheckFailure).toBe('unreachable');
  });

  it('fetchUserProfile.fulfilled clears the failure', () => {
    let state = reducer(initial(), {
      type: fetchUserProfile.rejected.type,
      payload: { message: 'offline', category: 'unreachable' },
    });
    state = reducer(state, {
      type: fetchUserProfile.fulfilled.type,
      payload: someUser,
    });
    expect(state.profileCheckFailure).toBeNull();
    expect(state.clerkUser).toEqual(someUser);
  });

  it('loginWithClerk.fulfilled clears the failure', () => {
    let state = reducer(initial(), {
      type: fetchUserProfile.rejected.type,
      payload: { message: 'no token', category: 'no_token' },
    });
    state = reducer(state, {
      type: loginWithClerk.fulfilled.type,
      payload: someUser,
    });
    expect(state.profileCheckFailure).toBeNull();
    expect(state.clerkUser).toEqual(someUser);
  });

  it('logoutFromClerk.fulfilled sets no_token so the gate re-shows', () => {
    // A lingering 'unreachable' from an earlier outage must not suppress the
    // gate after an explicit logout.
    let state = reducer(initial(), {
      type: fetchUserProfile.rejected.type,
      payload: { message: 'offline', category: 'unreachable' },
    });
    state = reducer(state, { type: logoutFromClerk.fulfilled.type });
    expect(state.profileCheckFailure).toBe('no_token');
    expect(state.clerkUser).toBeNull();
  });

  it('clearClerkUser (auth-expired broadcast) sets auth for re-auth copy', () => {
    let state = reducer(initial(), {
      type: fetchUserProfile.fulfilled.type,
      payload: someUser,
    });
    state = reducer(state, clearClerkUser());
    expect(state.clerkUser).toBeNull();
    expect(state.profileCheckFailure).toBe('auth');
    expect(state.needsLoginAttention).toBe(true);
  });
});

describe('shouldShowSignupGate', () => {
  const base = {
    clerkUser: null as GatewayUser | null,
    isProfileChecked: true,
    profileCheckFailure: null as AuthState['profileCheckFailure'],
  };

  it.each([
    // [description, overrides, isE2E, expected]
    ['new user (checked, no failure recorded yet)', {}, false, true],
    ['no stored token', { profileCheckFailure: 'no_token' as const }, false, true],
    ['session genuinely expired', { profileCheckFailure: 'auth' as const }, false, true],
    ['gateway unreachable — offline launch must pass through', { profileCheckFailure: 'unreachable' as const }, false, false],
    ['profile check still pending — no flash', { isProfileChecked: false }, false, false],
    ['user loaded', { clerkUser: someUser }, false, false],
    ['E2E test mode bypasses', { profileCheckFailure: 'no_token' as const }, true, false],
  ])('%s', (_desc, overrides, isE2E, expected) => {
    expect(shouldShowSignupGate({ ...base, ...overrides }, isE2E)).toBe(expected);
  });

  it('where visitors may try first, only an expired session gates', () => {
    const shown = (profileCheckFailure: AuthState['profileCheckFailure']): boolean =>
      shouldShowSignupGate({ ...base, profileCheckFailure }, false, true);
    expect([shown(null), shown('no_token'), shown('unreachable'), shown('auth')]).toEqual([false, false, false, true]);
    expect(shouldShowSignupGate({ ...base, isAuthenticating: true }, false, true)).toBe(true);
    expect(shouldShowSignupGate({ ...base, loginError: 'You are offline.' }, false, true)).toBe(true);
  });
});

// S-610 (D-872): a sign-in that did not finish says why, with Try again; a superseded attempt is silent.
describe('authSlice sign-in outcome (S-610)', () => {
  it('a failed sign-in sets loginError; the next attempt clears it', () => {
    let s = reducer(initial(), { type: loginWithClerk.pending.type });
    s = reducer(s, { type: loginWithClerk.rejected.type, payload: 'Sign-in timed out' });
    expect(s.isAuthenticating).toBe(false);
    expect(s.loginError).toBe('Sign-in timed out');
    s = reducer(s, { type: loginWithClerk.pending.type });
    expect(s.loginError).toBeNull();
    expect(s.isAuthenticating).toBe(true);
  });

  it('a superseded attempt neither ends the newer attempt nor shows an error', () => {
    let s = reducer(initial(), { type: loginWithClerk.pending.type });
    s = reducer(s, { type: loginWithClerk.pending.type }); // the newer Sign in
    s = reducer(s, { type: loginWithClerk.rejected.type, payload: LOGIN_SUPERSEDED });
    expect(s.isAuthenticating).toBe(true);
    expect(s.loginError).toBeNull();
  });

  it('a late browser callback shows a plain notice to a signed-out user only', () => {
    const s = reducer(initial(), lateSignInCallback('expired'));
    expect(s.loginError).toBe(lateCallbackMessage('expired'));
    expect(s.loginError).toMatch(/Try again/);
    const signedIn = reducer(reducer(initial(), { type: fetchUserProfile.fulfilled.type, payload: someUser }), lateSignInCallback('superseded'));
    expect(signedIn.loginError).toBeNull();
  });

  it('cancel clears the notice', () => {
    const s = reducer(reducer(initial(), lateSignInCallback('unknown')), cancelLogin());
    expect(s.loginError).toBeNull();
  });
});
