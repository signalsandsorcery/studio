/**
 * Clerk authentication for Electron using OAuth PKCE flow
 *
 * Implements proper OAuth 2.0 PKCE flow for desktop applications.
 */
import { shell } from 'electron';
import * as crypto from 'crypto';
import { LoopbackCallbackHost, LoopbackCallbackHostOptions, LateCallbackReason, PendingAuthFlow } from './loopback-callback';

import {
  trackAuthBrowserOpened,
  trackAuthCallbackFailed,
  trackAuthCallbackReceived,
  trackAuthTokenExchangeFailed,
  trackAuthTokenExchangeSuccess,
} from '../services/analytics';
import { getOrCreateFunnelId } from './funnel-id';
import { assertOnline } from '../services/trial-offline';
import { storeToken, storeRefreshToken, getRefreshToken, getToken, getTokenExpiry } from './token-storage';

// Configuration
const GATEWAY_URL = 'https://sas-gateway.fly.dev';
const REDIRECT_URI = 'http://127.0.0.1:43110/callback';
const CLERK_DOMAIN = 'https://clerk.signalsandsorceryapi.com';
const CLERK_CLIENT_ID = '5fNSGqj1EA90v2uY';

/**
 * The loopback callback port. FIXED in production: the gateway's /auth/electron falls back to
 * http://127.0.0.1:43110/callback whenever its 10-minute redirect cookie is gone (a slow sign-in), so the
 * app must be listening on exactly this port. Tests run the listener on port 0 (OS-assigned).
 */
export const LOOPBACK_PORT = 43110;

/**
 * S-610: one sign-in flow waits this long for its callback. Signing in with an existing account through
 * Clerk's emailed code takes minutes (the old 2-minute one-shot listener closed under it). "Copy login
 * link" re-arms it.
 */
export const AUTH_CALLBACK_TIMEOUT_MS = 15 * 60_000;

/** S-610: after the last flow ended the listener stays up this long so a late browser gets a plain page. */
export const AUTH_CALLBACK_LINGER_MS = 10 * 60_000;

/** The pending flow (for cancel and "Copy login link"); null when none. */
let activeFlow: PendingAuthFlow | null = null;

/**
 * The auth URL of the in-flight flow, kept so the "Copy login link" fallback
 * can hand it to the user when `shell.openExternal` failed or the browser
 * never surfaced. Only meaningful while `activeFlow` is set.
 */
let lastAuthUrl: string | null = null;

/** Told when a callback arrives for a flow that is not the active one (the app offers "Try again"). */
let lateCallbackListener: ((reason: LateCallbackReason) => void) | null = null;
export function setLateCallbackListener(listener: ((reason: LateCallbackReason) => void) | null): void {
  lateCallbackListener = listener;
}

/** The production host (port 43110, the Clerk token exchange, analytics); tests override port/timers. */
export function createDefaultLoopbackHost(overrides: Partial<LoopbackCallbackHostOptions> = {}): LoopbackCallbackHost {
  return new LoopbackCallbackHost({
    port: LOOPBACK_PORT,
    flowTimeoutMs: AUTH_CALLBACK_TIMEOUT_MS,
    lingerMs: AUTH_CALLBACK_LINGER_MS,
    exchange: (code: string, verifier: string): Promise<string> => exchangeCodeForToken(code, verifier),
    onLateCallback: (reason: LateCallbackReason): void => lateCallbackListener?.(reason),
    onCallbackReceived: (): void => trackAuthCallbackReceived(),
    onCallbackFailed: (category: string): void => trackAuthCallbackFailed(category),
    ...overrides,
  });
}

let host: LoopbackCallbackHost | null = null;
/** The one loopback listener host (created on first use). */
function loopbackHost(): LoopbackCallbackHost {
  if (!host) host = createDefaultLoopbackHost();
  return host;
}

/** Tests only: replace the host (e.g. one on port 0 with a fake clock). Returns the previous one. */
export function __setLoopbackHostForTests(next: LoopbackCallbackHost | null): LoopbackCallbackHost | null {
  const prev = host;
  host = next;
  activeFlow = null;
  return prev;
}

/**
 * Return the auth URL of the in-flight OAuth flow (or null when no flow is
 * active). Re-arms the callback timeout so a user who copies the link and
 * signs in slowly isn't cut off mid-flow.
 */
export function getPendingAuthUrl(): string | null {
  if (!activeFlow) return null;
  activeFlow.resetTimeout();
  return lastAuthUrl;
}

/**
 * In-flight refresh dedupe: concurrent gateway calls that all notice a
 * near-expiry token must trigger ONE refresh, not N. Mirrors the
 * `clerkLoginInFlight` coalescing in the auth IPC.
 */
let refreshInFlight: Promise<string> | null = null;

/**
 * Abort the in-flight OAuth flow (if any). Safe to call when no flow is
 * active. Called by the `auth:cancel-login` IPC when the user clicks
 * "Didn't see the browser? Open again" or "Cancel" on the login overlay.
 */
export function cancelOAuthFlow(): void {
  if (!activeFlow) return;
  const flow = activeFlow;
  // Null synchronously so a retry can start a fresh flow immediately. The listener stays up (lingers)
  // so the cancelled tab, if it comes back, gets a plain "cancelled" page instead of a dead one.
  activeFlow = null;
  flow.cancel();
}

/**
 * Categorize an exchange-code-for-token failure into a stable error type
 * for analytics. Keep this list small — too many categories make the GA4
 * report harder to read than fewer with `error_message` in a secondary param.
 */
function categorizeTokenExchangeError(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (msg.includes('aborterror') || msg.includes('aborted')) return 'aborted';
    if (msg.includes('timeout') || msg.includes('etimedout')) return 'timeout';
    if (msg.includes('econnrefused') || msg.includes('enotfound') || msg.includes('network')) {
      return 'network';
    }
    if (msg.includes('400') || msg.includes('401') || msg.includes('403') || msg.includes('404')) {
      return 'http_4xx';
    }
    if (msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504')) {
      return 'http_5xx';
    }
    if (msg.includes('parse') || msg.includes('json')) return 'parse_error';
    if (msg.includes('no token received')) return 'no_token_in_response';
  }
  return 'unknown';
}

/**
 * Generate a random string for PKCE code_verifier
 */
function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Generate code_challenge from code_verifier using SHA256
 */
function generateCodeChallenge(verifier: string): string {
  return crypto
    .createHash('sha256')
    .update(verifier)
    .digest('base64url');
}

/**
 * Generate a random state parameter for CSRF protection
 */
function generateState(): string {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * Exchange authorization code for access token.
 *
 * Phase C2: every exit path emits an analytics event so we can see exactly
 * which sub-step of the OAuth flow is failing in production. Categorization
 * lives in `categorizeTokenExchangeError` so the GA4 report shows
 * `network` / `timeout` / `http_4xx` / etc. instead of just "failed".
 */
async function exchangeCodeForToken(
  code: string,
  codeVerifier: string
): Promise<string> {
  const tokenUrl = `${CLERK_DOMAIN}/oauth/token`;
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('Clerk token exchange');

  try {
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLERK_CLIENT_ID,
        code: code,
        code_verifier: codeVerifier,
        redirect_uri: `${GATEWAY_URL}/auth/callback`,
      }).toString(),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Token exchange failed: ${response.status} - ${errorText}`);
    }

    const data = await response.json();
    console.log('[Auth] Token response keys:', Object.keys(data));

    // Persist the refresh token (issued only when `offline_access` is granted)
    // so the short-lived id_token can be silently refreshed later instead of
    // forcing the user to re-login. Absent for legacy / no-offline_access
    // logins — fine, we just can't auto-refresh in that case.
    if (data.refresh_token) {
      await storeRefreshToken(data.refresh_token);
      console.log('[Auth] Stored refresh token');
    }

    // Use id_token for API authentication; backend skips at_hash validation.
    if (data.id_token) {
      console.log('[Auth] Using id_token for authentication');
      const decoded = decodeJWT(data.id_token);
      if (decoded) {
        console.log('[Auth] Token issuer:', decoded.iss, 'sub:', decoded.sub);
      }
      trackAuthTokenExchangeSuccess();
      return data.id_token;
    }

    if (data.access_token) {
      console.log('[Auth] Using access_token (fallback)');
      trackAuthTokenExchangeSuccess();
      return data.access_token;
    }

    throw new Error('No token received from Clerk');
  } catch (error) {
    trackAuthTokenExchangeFailed(categorizeTokenExchangeError(error));
    throw error;
  }
}

/**
 * Silently mint a fresh id_token from the stored refresh_token (Clerk
 * `grant_type=refresh_token`, direct app→Clerk, same PKCE public client). On
 * success, persists the new id_token AND the (possibly rotated) refresh_token,
 * and returns the new id_token.
 *
 * Throws if there is no stored refresh_token (legacy login / offline_access not
 * granted) or the grant fails (revoked/expired refresh token). Callers treat a
 * throw as "couldn't refresh" — only a refresh failure on a real auth rejection
 * should ever surface a re-login prompt, and only for user-initiated actions.
 *
 * Concurrency-safe: a single in-flight refresh is shared across callers.
 */
export async function refreshAccessToken(): Promise<string> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('Clerk token refresh');
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async (): Promise<string> => {
    const refreshToken = await getRefreshToken();
    if (!refreshToken) {
      throw new Error('No refresh token available');
    }

    const response = await fetch(`${CLERK_DOMAIN}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: CLERK_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Token refresh failed: ${response.status} - ${errorText}`);
    }

    const data = await response.json();
    const newIdToken: string | undefined = data.id_token ?? data.access_token;
    if (!newIdToken) {
      throw new Error('No id_token in refresh response');
    }

    await storeToken(newIdToken);
    // Clerk rotates refresh tokens — persist the replacement so the NEXT
    // refresh uses the current one.
    if (data.refresh_token) {
      await storeRefreshToken(data.refresh_token);
    }
    console.log('[Auth] Refreshed id_token via refresh_token grant');
    return newIdToken;
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

/** Refresh the id_token this many seconds before its `exp` to avoid lapses. */
const TOKEN_REFRESH_SKEW_SEC = 30;

/**
 * Return an auth token valid for ~the next 30s, refreshing PROACTIVELY when a
 * refresh_token is available so the short-lived id_token doesn't lapse mid-use.
 * This is the token accessor every gateway call should use.
 *
 * - Child processes (MCP) receive the token via `CLERK_AUTH_TOKEN` and cannot
 *   refresh — the injected value is returned as-is.
 * - Returns null ONLY when there is genuinely no stored token (never logged in /
 *   logged out). Callers must treat null as "this action needs login" and
 *   surface it inline — NOT as a session-expired global logout.
 * - If a warranted refresh fails, the existing (possibly stale) token is
 *   returned so the request proceeds and, if truly invalid, gets a real 401 from
 *   the gateway — i.e. the user is only told to re-login AFTER a network attempt.
 */
export async function getValidAuthToken(): Promise<string | null> {
  if (process.env.CLERK_AUTH_TOKEN) return process.env.CLERK_AUTH_TOKEN;

  const token = await getToken();
  if (!token) return null;

  const exp = await getTokenExpiry();
  const now = Math.floor(Date.now() / 1000);
  const nearExpiry = exp !== null && exp - now < TOKEN_REFRESH_SKEW_SEC;
  if (nearExpiry && (await getRefreshToken())) {
    try {
      return await refreshAccessToken();
    } catch (err) {
      console.warn('[Auth] Proactive token refresh failed; using existing token:', err);
    }
  }
  return token;
}

/**
 * Build the authentication URL with PKCE parameters.
 *
 * Phase C2: forwards the funnel_id to the gateway as a query param so the
 * gateway can attach it to the auth_callback_received event and (after the
 * /v1/me upsert) to the user_created event. This is the cross-surface
 * correlation key — see funnel-id.ts.
 */
function buildAuthUrl(codeChallenge: string, state: string, funnelId: string): string {
  const params = new URLSearchParams({
    redirect_url: REDIRECT_URI,
    code_challenge: codeChallenge,
    state: state,
    funnel_id: funnelId,
  });

  return `${GATEWAY_URL}/auth/electron?${params.toString()}`;
}

/**
 * Start the OAuth PKCE authentication flow
 * Returns the JWT token on success
 */
export async function startOAuthFlow(): Promise<string> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1: no browser sign-in, no token exchange
  assertOnline('Clerk sign-in');
  try {
    // Generate PKCE parameters
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);
    const state = generateState();

    // Mint (or reuse) this install's funnel_id. The website deliberately does
    // NOT try to hand one across the .dmg download hop (a URL fragment can't
    // survive download → install); the app is the funnel_id origin, and the
    // same ID is reused across retries within this install.
    const funnelId = getOrCreateFunnelId();

    console.log('[Auth] Generated PKCE parameters');

    // S-610: the listener is up and this flow registered BEFORE a previous flow is retired (superseded):
    // there is never a moment with nothing listening on the callback port.
    const flow = await loopbackHost().begin(state, codeVerifier);
    activeFlow = flow;
    const authUrl = buildAuthUrl(codeChallenge, state, funnelId);
    lastAuthUrl = authUrl;

    // Never log the URL: it carries the state.
    console.log('[Auth] Opening browser for sign-in');
    try {
      await shell.openExternal(authUrl);
    } catch (openErr) {
      // Swallow the cancellation rejection first so the orphaned promise
      // doesn't surface as an unhandled rejection.
      flow.token.catch(() => undefined);
      if (activeFlow === flow) activeFlow = null;
      flow.cancel();
      throw new Error(
        `Could not open your browser for login${
          openErr instanceof Error ? `: ${openErr.message}` : ''
        }. Use "Copy login link" to open it manually.`
      );
    }
    trackAuthBrowserOpened();

    // Wait for callback and token exchange
    try {
      const token = await flow.token;
      console.log('[Auth] Successfully received token');
      return token;
    } finally {
      if (activeFlow === flow) activeFlow = null;
    }
  } catch (error) {
    console.error('[Auth] Flow failed:', error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/**
 * Decode JWT token (without verification - just for display purposes)
 */
export function decodeJWT(token: string): any {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new Error('Invalid JWT format');
    }

    const payload = parts[1];
    const decoded = Buffer.from(payload, 'base64url').toString('utf-8');
    return JSON.parse(decoded);
  } catch (error) {
    console.error('Failed to decode JWT:', error);
    return null;
  }
}
