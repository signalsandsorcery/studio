import { ipcMain, clipboard, BrowserWindow } from 'electron';
import {
  trackAuthLoginStarted,
  trackAuthLoginSuccess,
  trackAuthLoginFailed,
  trackAuthLogout,
} from '../services/analytics';

/**
 * Clerk auth + gateway-client IPC handlers (auth:* and gateway:*). Extracted
 * verbatim from ipc.ts (god-file split W8). The clerkLoginInFlight coalescing
 * promise is local closure state, recreated per registration exactly as before.
 * All collaborators are loaded via dynamic import; paths bumped one level for
 * the new ipc-handlers/ depth.
 */
export function registerAuthGatewayHandlers(): void {
  // Clerk OAuth handling.
  //
  // S-610: a double-click (a second call within SIGN_IN_COALESCE_MS) attaches to the in-flight attempt —
  // one browser tab, one result. A LATER Sign in starts a new flow that supersedes the first cleanly: the
  // listener stays up, the old state is retired (its tab gets a "replaced" page if it comes back) and the
  // old caller resolves with code AUTH_SUPERSEDED, which the renderer ignores.
  const SIGN_IN_COALESCE_MS = 2000;
  type LoginResult = { success: boolean; token?: string; error?: string; code?: string };
  let clerkLoginInFlight: { promise: Promise<LoginResult>; startedAt: number } | null = null;

  // S-610: a callback for an expired / replaced / cancelled / unknown sign-in reached the listener: the
  // browser page already said so; tell the renderer so it can offer "Try again" (D-872).
  void import('../auth/clerk-oauth')
    .then((mod) => {
      if (typeof mod.setLateCallbackListener !== 'function') return;
      mod.setLateCallbackListener((reason: string): void => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('auth-late-callback', { reason });
        }
      });
    })
    .catch((err: unknown) => console.warn('[IPC] late-callback listener not set:', err));

  ipcMain.handle('auth:clerk-login', async () => {
    if (clerkLoginInFlight && Date.now() - clerkLoginInFlight.startedAt < SIGN_IN_COALESCE_MS) {
      return clerkLoginInFlight.promise;
    }
    const attempt = (async (): Promise<LoginResult> => {
      try {
        trackAuthLoginStarted();
        const { startOAuthFlow } = await import('../auth/clerk-oauth');
        const idToken = await startOAuthFlow();

        const { storeToken } = await import('../auth/token-storage');
        await storeToken(idToken);

        console.log('[IPC] Auth token stored successfully');

        trackAuthLoginSuccess();
        return { success: true, token: idToken };
      } catch (error) {
        const reason = (error as { reason?: unknown } | null)?.reason;
        if (reason === 'superseded' || reason === 'cancelled') {
          // Not a failure: a newer Sign in replaced this one, or the user cancelled.
          return { success: false, error: error instanceof Error ? error.message : String(error), code: reason === 'superseded' ? 'AUTH_SUPERSEDED' : 'AUTH_CANCELLED' };
        }
        console.error('[IPC] Clerk OAuth failed:', error instanceof Error ? error.message : String(error));
        trackAuthLoginFailed(error instanceof Error ? error.message : String(error));
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          code: reason === 'expired' ? 'AUTH_EXPIRED' : 'AUTH_FAILED',
        };
      }
    })();
    const entry = { promise: attempt, startedAt: Date.now() };
    clerkLoginInFlight = entry;
    try {
      return await attempt;
    } finally {
      if (clerkLoginInFlight === entry) clerkLoginInFlight = null;
    }
  });

  // Abort an in-flight OAuth flow (rejects its token promise as cancelled; the
  // listener lingers so the cancelled tab gets a plain page). "Didn't see the
  // browser? Open again" cancels first, then starts a fresh flow.
  ipcMain.handle('auth:cancel-login', async () => {
    try {
      const { cancelOAuthFlow } = await import('../auth/clerk-oauth');
      cancelOAuthFlow();
      return { success: true };
    } catch (error) {
      console.error('[IPC] Cancel login failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // "Copy login link" fallback for when shell.openExternal fails silently
  // (locked-down browsers, weird default-browser states). The URL is copied
  // in the main process — the renderer never handles it — and the in-flight
  // callback timeout is re-armed so a slow manual sign-in isn't cut off.
  ipcMain.handle('auth:copy-pending-auth-url', async () => {
    try {
      const { getPendingAuthUrl } = await import('../auth/clerk-oauth');
      const authUrl = getPendingAuthUrl();
      if (!authUrl) {
        return { success: false, error: 'No login in progress' };
      }
      // Electron 44+ clipboard.writeText returns a Promise; await it so a refused write reports failure.
      await clipboard.writeText(authUrl);
      return { success: true };
    } catch (error) {
      console.error('[IPC] Copy pending auth URL failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('auth:clerk-logout', async () => {
    try {
      const { clearToken, clearRefreshToken } = await import('../auth/token-storage');
      clearToken();
      clearRefreshToken();
      trackAuthLogout();
      return { success: true };
    } catch (error) {
      console.error('[IPC] Logout failed:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('auth:get-token', async () => {
    try {
      // getValidAuthToken (vs raw token-storage getToken) proactively refreshes
      // a near-expiry id_token via the refresh-token grant, so consumers — the
      // embedded arranger's token handoff in particular — never receive a
      // token that is about to lapse. Returns null when signed out.
      const { getValidAuthToken } = await import('../auth/clerk-oauth');
      const token = await getValidAuthToken();
      return { success: true, token };
    } catch (error) {
      console.error('[IPC] Get token failed:', error);
      return { success: false, token: null };
    }
  });

  ipcMain.handle('auth:has-token', async () => {
    try {
      const { hasToken } = await import('../auth/token-storage');
      return { success: true, hasToken: hasToken() };
    } catch (error) {
      return { success: false, hasToken: false };
    }
  });

  ipcMain.handle('auth:is-token-expired', async () => {
    try {
      const { isTokenExpired } = await import('../auth/token-storage');
      return { expired: await isTokenExpired() };
    } catch (error) {
      console.error('[IPC] Token expiry check failed:', error);
      return { expired: true };
    }
  });

  // Gateway API handlers - centralized gateway client
  ipcMain.handle('gateway:gemini-chat-completion', async (_, request: any) => {
    try {
      const { geminiChatCompletion } = await import('../services/gateway-client');
      const response = await geminiChatCompletion(request);
      return { success: true, data: response };
    } catch (error: any) {
      console.error('[IPC] Gemini chat completion failed:', error);
      return { success: false, error: error?.message || 'Gemini chat completion failed' };
    }
  });

  ipcMain.handle('gateway:get-user', async () => {
    try {
      const { getUserProfile } = await import('../services/gateway-client');
      const user = await getUserProfile();
      return { success: true, data: user };
    } catch (error: any) {
      console.error('[IPC] Get user profile failed:', error);
      // Forward the failure category so the renderer's signup gate can tell
      // "genuinely signed out" (no_token / auth → gate) from "gateway
      // unreachable" (offline launch must NOT lock token-holders out).
      // Duck-typed rather than instanceof — dynamic import can yield a
      // different class identity.
      const errorCategory = ['no_token', 'auth', 'unreachable'].includes(error?.category)
        ? error.category
        : 'unreachable';
      return {
        success: false,
        error: error?.message || 'Failed to get user profile',
        errorCategory,
      };
    }
  });

  ipcMain.handle('gateway:get-usage', async () => {
    try {
      const { getUserUsage } = await import('../services/gateway-client');
      const usage = await getUserUsage();
      // Gateway returns nested { tier, tokens: {...}, audio: {...} }
      // Frontend TokenUsageInfo expects flat { tier, daily_used, ... }
      const data = {
        tier: usage.tier,
        tier_display_name: usage.tier_display_name,
        ...usage.tokens,
      };
      return { success: true, data };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[IPC] Get user usage failed:', message);
      return { success: false, error: message };
    }
  });
}
