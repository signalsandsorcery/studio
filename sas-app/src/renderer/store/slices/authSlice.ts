import { createSlice, createAsyncThunk, PayloadAction } from '@reduxjs/toolkit';
import type { LLMProvider } from '../../../shared/types/llm-types';
import { getMe, startLogin, logout, GatewayUser } from '../../services/api/gateway-client';
import { isBrowserShimActive } from '../../services/browserModeAuth';
import type { ProfileFetchFailureCategory } from '../../../shared/types/gateway-client.types';

type TierLevel = 'none' | 'basic';

/** Rejection payload of fetchUserProfile — message plus the gate category. */
interface ProfileFetchRejection {
  message: string;
  category: ProfileFetchFailureCategory;
}

interface ProviderConfig {
  provider: LLMProvider;
  apiKey: string;
  status: 'valid' | 'invalid' | 'unchecked';
}

interface AuthState {
  // LLM provider config (existing)
  providerConfig: ProviderConfig | null;
  tier: TierLevel;

  // Clerk auth (new)
  clerkUser: GatewayUser | null;
  isAuthenticating: boolean;
  /** True when auth expired — drives login button pulse animation. Cleared on successful login. */
  needsLoginAttention: boolean;

  // General state
  isLoading: boolean;
  /** True once the initial fetchUserProfile has resolved (fulfilled or rejected) */
  isProfileChecked: boolean;
  /**
   * Why the last profile fetch failed (null when it succeeded / hasn't run).
   * 'unreachable' means the gateway couldn't be consulted — the signup gate
   * must NOT block on it, or an offline launch locks registered users out.
   */
  profileCheckFailure: ProfileFetchFailureCategory | null;
  error: string | null;
  /**
   * S-610 (D-872): why the last sign-in did not finish, in plain words, or null. The signup gate shows it
   * with a "Try again" button. Never set for a superseded or cancelled attempt (those are not failures).
   */
  loginError: string | null;
}

const initialState: AuthState = {
  providerConfig: null,
  tier: 'none',
  clerkUser: null,
  isAuthenticating: false,
  needsLoginAttention: false,
  isLoading: true,
  isProfileChecked: false,
  profileCheckFailure: null,
  error: null,
  loginError: null,
};

/** S-610: rejection value of a sign-in attempt a newer Sign in (or Cancel) replaced — ignored by the reducer. */
export const LOGIN_SUPERSEDED = 'AUTH_SUPERSEDED';

/** S-610: the plain-words notice for a browser that came back for an old sign-in. */
export function lateCallbackMessage(reason: string): string {
  switch (reason) {
    case 'expired':
      return 'That sign-in took too long and expired. Click Try again to sign in.';
    case 'superseded':
      return 'That sign-in link was replaced by a newer one. Finish the newest sign-in in your browser, or click Try again.';
    case 'cancelled':
      return 'That sign-in was cancelled. Click Try again to sign in.';
    default:
      return 'That sign-in link expired or was replaced. Click Try again to sign in.';
  }
}

// Check stored authentication and determine tier
export const checkAuth = createAsyncThunk(
  'auth/checkAuth',
  async () => {
    const providerConfig = await window.electronAPI.store.get('providerConfig');

    // Tidy obsolete provider keys. OpenAI/GPT (and the never-used groq) support
    // was removed — the app is single-provider Gemini and auth is via Clerk.
    // Best-effort; harmless if the keys are absent.
    await window.electronAPI.store.delete('openaiApiKey');
    await window.electronAPI.store.delete('groqApiKey');
    await window.electronAPI.store.delete('llmProvider');

    // Clean up any leftover PAT token or user data
    await window.electronAPI.store.delete('patToken');
    await window.electronAPI.store.delete('user');
    
    let tier: TierLevel = 'none';
    
    if (providerConfig) {
      // Has LLM key - basic tier
      tier = 'basic';
    }
    
    return { providerConfig, tier };
  }
);

// Set provider configuration (provider + API key)
export const setProviderConfig = createAsyncThunk(
  'auth/setProviderConfig',
  async (config: { provider: LLMProvider; apiKey: string; status?: 'valid' | 'invalid' | 'unchecked' }) => {
    const providerConfig: ProviderConfig = {
      provider: config.provider,
      apiKey: config.apiKey,
      status: config.status || 'unchecked'
    };
    await window.electronAPI.store.set('providerConfig', providerConfig);
    return providerConfig;
  }
);

// Clear provider configuration
export const clearProviderConfig = createAsyncThunk(
  'auth/clearProviderConfig',
  async () => {
    await window.electronAPI.store.delete('providerConfig');
  }
);

// Clear all credentials
export const clearAllCredentials = createAsyncThunk(
  'auth/clearAll',
  async () => {
    await window.electronAPI.store.delete('providerConfig');
    // Clean up legacy keys
    await window.electronAPI.store.delete('groqApiKey');
    await window.electronAPI.store.delete('openaiApiKey');
    await window.electronAPI.store.delete('llmProvider');
    await window.electronAPI.store.delete('patToken');
    await window.electronAPI.store.delete('user');
  }
);

// Clerk OAuth login flow
export const loginWithClerk = createAsyncThunk(
  'auth/loginWithClerk',
  async (_, { dispatch, rejectWithValue }) => {
    try {
      console.log('[Auth] Starting OAuth login flow...');

      // Start OAuth flow (opens browser)
      const loginResult = await startLogin();
      console.log('[Auth] OAuth result:', loginResult.success ? 'SUCCESS' : 'FAILED');

      if (!loginResult.success) {
        // In Web Studio Clerk owns the in-page dialog. There is no separate
        // browser callback to wait for, and dismissing it must allow a retry.
        if (loginResult.code === 'AUTH_PENDING' && typeof window !== 'undefined' &&
            isBrowserShimActive(window.electronAPI)) {
          dispatch(authSlice.actions.webLoginOpened());
          return rejectWithValue(LOGIN_SUPERSEDED);
        }
        // S-610: a newer Sign in replaced this attempt, the user cancelled, or browser modal is still open (pending): not a failure to show.
        if (
          loginResult.code === 'AUTH_SUPERSEDED' ||
          loginResult.code === 'AUTH_CANCELLED' ||
          loginResult.code === 'AUTH_PENDING' ||
          Boolean((loginResult as { pending?: boolean }).pending)
        ) {
          return rejectWithValue(LOGIN_SUPERSEDED);
        }
        console.error('[Auth] Login failed:', loginResult.error);
        return rejectWithValue(loginResult.error || 'Login failed');
      }

      console.log('[Auth] OAuth successful, fetching user profile...');

      // After successful login, get user profile from gateway
      const userResult = await getMe();
      console.log('[Auth] User profile result:', userResult.success ? 'SUCCESS' : 'FAILED');

      if (!userResult.success || !userResult.data) {
        console.error('[Auth] Failed to fetch profile:', userResult.error);
        return rejectWithValue(userResult.error || 'Failed to fetch user profile');
      }

      console.log('[Auth] Login complete! User:', userResult.data.email);
      return userResult.data;
    } catch (error) {
      console.error('[Auth] Login error:', error);
      return rejectWithValue(error instanceof Error ? error.message : 'Login failed');
    }
  }
);

// Fetch current user profile
export const fetchUserProfile = createAsyncThunk(
  'auth/fetchUserProfile',
  async (_, { rejectWithValue }) => {
    try {
      const result = await getMe();

      if (!result.success || !result.data) {
        return rejectWithValue({
          message: result.error || 'Failed to fetch user profile',
          category: result.errorCategory ?? 'unreachable',
        } satisfies ProfileFetchRejection);
      }

      return result.data;
    } catch (error) {
      // IPC itself failed — the gateway was never consulted.
      return rejectWithValue({
        message: error instanceof Error ? error.message : 'Failed to fetch profile',
        category: 'unreachable',
      } satisfies ProfileFetchRejection);
    }
  }
);

// Logout from Clerk
export const logoutFromClerk = createAsyncThunk(
  'auth/logoutFromClerk',
  async (_, { rejectWithValue }) => {
    try {
      const result = await logout();

      if (!result.success) {
        return rejectWithValue(result.error || 'Logout failed');
      }
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Logout failed');
    }
  }
);

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    setError: (state, action: PayloadAction<string | null>) => {
      state.error = action.payload;
    },
    clearClerkUser: (state) => {
      state.clerkUser = null;
      state.needsLoginAttention = true;
      // The session genuinely expired (auth-expired broadcast) — the gate
      // should show, with the re-auth copy rather than "create account".
      state.profileCheckFailure = 'auth';
      console.log('[AuthSlice] clearClerkUser - clerkUser cleared due to auth expiration');
    },
    /** S-610: a browser came back for an expired / replaced / cancelled sign-in (signed-out users only). */
    lateSignInCallback: (state, action: PayloadAction<string>) => {
      if (state.clerkUser) return;
      state.loginError = lateCallbackMessage(action.payload);
    },
    clearLoginError: (state) => {
      state.loginError = null;
    },
    webLoginOpened: (state) => {
      state.isAuthenticating = false;
    },
    cancelLogin: (state) => {
      state.isAuthenticating = false;
      state.error = null;
      state.loginError = null;
      console.log('[AuthSlice] cancelLogin - authentication cancelled by user');
    },
  },
  extraReducers: (builder) => {
    builder
      // Check auth
      .addCase(checkAuth.pending, (state) => {
        state.isLoading = true;
      })
      .addCase(checkAuth.fulfilled, (state, action) => {
        state.isLoading = false;
        state.providerConfig = action.payload.providerConfig;
        state.tier = action.payload.tier;
        state.error = null;
      })
      .addCase(checkAuth.rejected, (state) => {
        state.isLoading = false;
        state.providerConfig = null;
        state.tier = 'none';
      })
      // Set provider configuration
      .addCase(setProviderConfig.fulfilled, (state, action) => {
        state.providerConfig = action.payload;
        state.tier = 'basic';
        state.error = null;
      })
      // Clear provider configuration
      .addCase(clearProviderConfig.fulfilled, (state) => {
        state.providerConfig = null;
        state.tier = 'none';
        state.error = null;
      })
      // Clear all credentials
      .addCase(clearAllCredentials.fulfilled, (state) => {
        state.providerConfig = null;
        state.tier = 'none';
        state.error = null;
      })
      // Clerk login
      .addCase(loginWithClerk.pending, (state) => {
        state.isAuthenticating = true;
        state.error = null;
        state.loginError = null;
      })
      .addCase(loginWithClerk.fulfilled, (state, action) => {
        state.isAuthenticating = false;
        state.clerkUser = action.payload;
        state.needsLoginAttention = false;
        state.profileCheckFailure = null;
        state.error = null;
        state.loginError = null;
        console.log('[AuthSlice] loginWithClerk.fulfilled - clerkUser set:', action.payload);
      })
      .addCase(loginWithClerk.rejected, (state, action) => {
        // S-610: a superseded attempt must not end the NEWER attempt's "waiting for browser" state.
        if (action.payload === LOGIN_SUPERSEDED) return;
        state.isAuthenticating = false;
        state.clerkUser = null;
        state.error = action.payload as string;
        state.loginError = typeof action.payload === 'string' && action.payload ? action.payload : 'Sign-in did not finish.';
        console.error('[AuthSlice] loginWithClerk.rejected - error:', action.payload);
      })
      // Fetch user profile
      .addCase(fetchUserProfile.pending, (state) => {
        state.isLoading = true;
      })
      .addCase(fetchUserProfile.fulfilled, (state, action) => {
        state.isLoading = false;
        state.isProfileChecked = true;
        state.clerkUser = action.payload;
        state.needsLoginAttention = false;
        state.profileCheckFailure = null;
        state.error = null;
        console.log('[AuthSlice] fetchUserProfile.fulfilled - clerkUser set:', action.payload);
      })
      .addCase(fetchUserProfile.rejected, (state, action) => {
        state.isLoading = false;
        state.isProfileChecked = true;
        // Intentionally NOT clearing clerkUser here — if the user was already
        // logged in, preserve their session. Token expiry or network errors
        // should not flash the login overlay mid-session. Explicit logout
        // (logoutFromClerk.fulfilled) still correctly clears clerkUser.
        const rejection = action.payload as ProfileFetchRejection | undefined;
        state.profileCheckFailure = rejection?.category ?? 'unreachable';
        state.error = rejection?.message ?? 'Failed to fetch user profile';
        if (state.profileCheckFailure === 'no_token') {
          console.debug('[AuthSlice] fetchUserProfile.rejected (signed out):', state.error, state.profileCheckFailure);
        } else {
          console.error('[AuthSlice] fetchUserProfile.rejected - error:', state.error, state.profileCheckFailure);
        }
      })
      // Clerk logout
      .addCase(logoutFromClerk.fulfilled, (state) => {
        state.clerkUser = null;
        state.needsLoginAttention = false;
        // Explicit logout means genuinely signed out — the gate should show
        // again (a lingering 'unreachable' from earlier must not suppress it).
        state.profileCheckFailure = 'no_token';
        state.error = null;
      })
      .addCase(logoutFromClerk.rejected, (state, action) => {
        state.error = action.payload as string;
      });
  },
});

export const { setError, clearClerkUser, cancelLogin, lateSignInCallback, clearLoginError } = authSlice.actions;
export default authSlice.reducer;

/**
 * Should the full-screen signup gate block the workstation?
 *
 * - Never before the initial profile check resolves (prevents a flash), and
 *   never when a user is loaded or E2E mode is on.
 * - 'unreachable' failures do NOT gate: the gateway couldn't be consulted
 *   (offline launch / outage), and blocking there locks registered users out
 *   of an otherwise-local app. Cloud actions surface their own errors.
 * - null / 'no_token' / 'auth' failures gate — genuinely signed out.
 * - Where visitors may try first (Web), only a session that has expired gates:
 *   somebody who never signed in makes a song and signs in when they want to.
 *   While that sign-in waits, or when it failed, the gate says so.
 *
 * Deliberately ignores isLoading: window-focus profile refetches used to
 * unmount/remount the overlay through the transient pending state.
 */
export function shouldShowSignupGate(
  auth: Pick<AuthState, 'clerkUser' | 'isProfileChecked' | 'profileCheckFailure'> & Partial<Pick<AuthState, 'isAuthenticating' | 'loginError'>>,
  isE2ETestMode: boolean,
  visitorsMayTry = false
): boolean {
  if (isE2ETestMode || auth.clerkUser || !auth.isProfileChecked) return false;
  if (visitorsMayTry && auth.profileCheckFailure !== 'auth') return Boolean(auth.isAuthenticating || auth.loginError);
  return auth.profileCheckFailure !== 'unreachable';
}

// Export the types for use in components
export type { TierLevel, ProviderConfig };
