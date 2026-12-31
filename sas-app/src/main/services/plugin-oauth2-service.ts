/**
 * Generic OAuth 2.0 authorization-code runner for plugin BYO-credential
 * integrations (SDK 3.7.0 `oauth2Authorize` et al.).
 *
 * Generalizes the battle-tested loopback patterns from `../auth/clerk-oauth.ts`
 * (single settle path, state CSRF check, timeout re-arm on copy-link,
 * EADDRINUSE surfacing, `closeAllConnections` teardown) for arbitrary
 * providers, minus PKCE: BYO integrations use the classic client_secret flow
 * (e.g. Freesound), and the secret is the USER'S own credential on the user's
 * own machine — there is no confidential app secret to protect.
 *
 * Differences from clerk-oauth on purpose:
 *  - the loopback port comes from the request's `redirectUri` (each provider
 *    credential registers its own fixed port; Clerk owns 43110);
 *  - no analytics funnel events — these are third-party provider logins, not
 *    the app's signup funnel;
 *  - token payloads are RETURNED to the caller (the credentials mixin), which
 *    persists them plugin-scoped; this module holds no token state.
 */
import * as http from 'http';
import * as url from 'url';
import * as crypto from 'crypto';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isWebAddress } from '../../shared/web-address';

// Electron is require()d inline (scoped-data.ts convention): this module is
// reached from plugin-host-impl's import graph, and several host suites mock
// `fs` without mocking `electron` — a top-level electron import explodes in
// their environment before any test runs.
function openExternal(targetUrl: string): Promise<void> {
  if (!isWebAddress(targetUrl)) return Promise.reject(new Error('Only a web address can be opened.'));
  const { shell } = require('electron') as typeof import('electron');
  return shell.openExternal(targetUrl);
}

/** Give up on the provider callback after this long (panel can re-arm). */
const DEFAULT_FLOW_TIMEOUT_MS = 300_000;

export interface OAuth2FlowRequest {
  /** Dedupe/identity key for the flow — `${pluginId}:${providerId}`. */
  flowKey: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  /** Must be http://localhost:<port>/<path> or http://127.0.0.1:<port>/<path>. */
  redirectUri: string;
  scopes?: string[];
  extraAuthParams?: Record<string, string>;
  timeoutMs?: number;
}

/** Raw token payload as returned by the provider's token endpoint. */
export interface OAuth2TokenPayload {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

interface ActiveFlow {
  server: http.Server;
  reject: (err: Error) => void;
  resetTimeout: () => void;
  authUrl: string;
  request: OAuth2FlowRequest;
}

/** One active flow per flowKey; a new authorize cancels its predecessor. */
const activeFlows = new Map<string, ActiveFlow>();

/** In-flight refresh dedupe per flowKey (mirrors clerk-oauth's coalescing). */
const refreshInFlight = new Map<string, Promise<OAuth2TokenPayload>>();

/** Parse + validate the loopback redirect URI. Throws on non-local hosts. */
export function parseLoopbackRedirect(redirectUri: string): { port: number; pathname: string } {
  const parsed = new URL(redirectUri);
  if (parsed.protocol !== 'http:') {
    throw new Error(`redirectUri must be http:// (got ${parsed.protocol})`);
  }
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(`redirectUri host must be localhost or 127.0.0.1 (got ${parsed.hostname})`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`redirectUri must carry an explicit port (got "${parsed.port}")`);
  }
  return { port, pathname: parsed.pathname || '/' };
}

/** True while an authorize flow is pending for this key. */
export function isFlowActive(flowKey: string): boolean {
  return activeFlows.has(flowKey);
}

/**
 * The pending flow's browser URL (copy-link fallback), or null. Re-arms the
 * timeout so a user who copies the link and signs in slowly isn't cut off.
 */
export function getPendingAuthorizeUrl(flowKey: string): string | null {
  const flow = activeFlows.get(flowKey);
  if (!flow) return null;
  flow.resetTimeout();
  return flow.authUrl;
}

/** The pending flow's original request — used by the OOB manual-code path. */
export function getPendingRequest(flowKey: string): OAuth2FlowRequest | null {
  return activeFlows.get(flowKey)?.request ?? null;
}

/** Abort the in-flight flow for this key (safe to call when none is active). */
export function cancelFlow(flowKey: string): void {
  const flow = activeFlows.get(flowKey);
  if (!flow) return;
  activeFlows.delete(flowKey);
  flow.reject(new Error('Authorization flow cancelled'));
}

function buildAuthorizeUrl(req: OAuth2FlowRequest, state: string): string {
  const params = new URLSearchParams({
    client_id: req.clientId,
    response_type: 'code',
    redirect_uri: req.redirectUri,
    state,
  });
  if (req.scopes?.length) params.set('scope', req.scopes.join(' '));
  for (const [k, v] of Object.entries(req.extraAuthParams ?? {})) params.set(k, v);
  const sep = req.authorizeUrl.includes('?') ? '&' : '?';
  return `${req.authorizeUrl}${sep}${params.toString()}`;
}

/** Minimal themed result page (success or failure) for the loopback browser tab. */
function resultPage(ok: boolean, detail: string): string {
  return `<html><head><meta charset="UTF-8"><style>
    body{font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;background:#22272e;color:#e6edf3}
    h1{margin-bottom:10px;font-size:24px;font-weight:600}
    p{margin:5px;color:#9198a1;font-size:14px}
    .icon{font-size:48px;margin-bottom:16px;color:${ok ? '#3fb950' : '#f85149'}}
  </style></head><body>
    <div class="icon">${ok ? '&#10003;' : '&#10007;'}</div>
    <h1>${ok ? 'Authorization Complete' : 'Authorization Failed'}</h1>
    <p>${detail}</p>
    <p>You can close this window and return to ${APP_DISPLAY_NAME.replace(/&/g, '&amp;')}.</p>
  </body></html>`;
}

/**
 * Exchange an authorization code at the provider's token endpoint
 * (form-encoded, RFC 6749 §4.1.3). Exported for the OOB manual-code path.
 */
export async function exchangeAuthorizationCode(
  req: Pick<OAuth2FlowRequest, 'tokenUrl' | 'clientId' | 'clientSecret' | 'redirectUri'>,
  code: string
): Promise<OAuth2TokenPayload> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: req.clientId,
    code,
    redirect_uri: req.redirectUri,
  });
  if (req.clientSecret) body.set('client_secret', req.clientSecret);

  const response = await fetch(req.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Token exchange failed: ${response.status} - ${text.slice(0, 300)}`);
  }
  const data = (await response.json()) as Partial<OAuth2TokenPayload>;
  if (!data.access_token) {
    throw new Error('No access_token in token response');
  }
  return data as OAuth2TokenPayload;
}

/**
 * Mint fresh tokens from a refresh_token (RFC 6749 §6). Single-flight per
 * flowKey: concurrent callers that all notice a near-expiry token trigger ONE
 * refresh, not N.
 */
export async function refreshTokens(
  flowKey: string,
  req: Pick<OAuth2FlowRequest, 'tokenUrl' | 'clientId' | 'clientSecret'>,
  refreshToken: string
): Promise<OAuth2TokenPayload> {
  const inFlight = refreshInFlight.get(flowKey);
  if (inFlight) return inFlight;

  const promise = (async (): Promise<OAuth2TokenPayload> => {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: req.clientId,
      refresh_token: refreshToken,
    });
    if (req.clientSecret) body.set('client_secret', req.clientSecret);

    const response = await fetch(req.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Token refresh failed: ${response.status} - ${text.slice(0, 300)}`);
    }
    const data = (await response.json()) as Partial<OAuth2TokenPayload>;
    if (!data.access_token) {
      throw new Error('No access_token in refresh response');
    }
    return data as OAuth2TokenPayload;
  })();

  refreshInFlight.set(flowKey, promise);
  try {
    return await promise;
  } finally {
    refreshInFlight.delete(flowKey);
  }
}

/**
 * Run the full browser + loopback authorization-code flow. Resolves with the
 * provider's token payload; the CALLER persists it. Cancels any prior flow
 * with the same key. The flow stays registered until it settles, so
 * `getPendingAuthorizeUrl` / `getPendingRequest` / `cancelFlow` work while
 * the user is off in the browser.
 */
export function runAuthorizationCodeFlow(req: OAuth2FlowRequest): Promise<OAuth2TokenPayload> {
  // A retry must not race the old server for the port.
  cancelFlow(req.flowKey);

  const { port, pathname } = parseLoopbackRedirect(req.redirectUri);
  const expectedState = crypto.randomBytes(16).toString('base64url');
  const authUrl = buildAuthorizeUrl(req, expectedState);
  const timeoutMs = req.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS;

  return new Promise<OAuth2TokenPayload>((resolve, reject) => {
    // Single settle path (clerk-oauth pattern): every resolve/reject funnels
    // through finish() so the timer is always cleared and the server always
    // torn down — including its keep-alive connections, which would otherwise
    // pin the port and EADDRINUSE a quick retry.
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      // Only clear the registry slot if it is still OURS — a cancelled zombie
      // flow settling late must not clobber its replacement.
      if (activeFlows.get(req.flowKey)?.server === server) {
        activeFlows.delete(req.flowKey);
      }
      try {
        server.close();
        server.closeAllConnections?.();
      } catch {
        // close() throws if the server never bound; ignore.
      }
      cb();
    };
    const settleResolve = (tokens: OAuth2TokenPayload): void => finish(() => resolve(tokens));
    const settleReject = (err: Error): void => finish(() => reject(err));

    const armTimeout = (): void => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      timeoutHandle = setTimeout(() => {
        settleReject(new Error('Authorization flow timed out'));
      }, timeoutMs);
    };

    const server = http.createServer(async (httpReq, res) => {
      const parsedUrl = url.parse(httpReq.url || '', true);

      // Favicon probes / scanners get a plain 404 so their sockets close.
      if (parsedUrl.pathname !== pathname) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      // A late browser refresh after the flow settled must not re-exchange.
      if (settled) {
        res.writeHead(410, { 'Content-Type': 'text/plain' });
        res.end('Authorization already completed. You can close this window.');
        return;
      }

      const { code, state, error } = parsedUrl.query;

      if (error) {
        const msg = typeof error === 'string' ? error : 'oauth_error';
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(resultPage(false, msg));
        settleReject(new Error(`Authorization error: ${msg}`));
        return;
      }
      if (state !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(resultPage(false, 'Invalid state parameter (CSRF check failed).'));
        settleReject(new Error('Invalid state parameter'));
        return;
      }
      if (!code || typeof code !== 'string') {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(resultPage(false, 'No authorization code received.'));
        settleReject(new Error('No authorization code received'));
        return;
      }

      try {
        const tokens = await exchangeAuthorizationCode(req, code);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(resultPage(true, 'Your account is now connected.'));
        settleResolve(tokens);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(resultPage(false, msg));
        settleReject(err instanceof Error ? err : new Error(msg));
      }
    });

    // listen() failures (EADDRINUSE from another program, EACCES, …) arrive
    // as 'error' events; without a listener they crash the main process.
    server.on('error', (err: NodeJS.ErrnoException) => {
      settleReject(
        new Error(
          err.code === 'EADDRINUSE'
            ? `The authorization port (127.0.0.1:${port}) is in use by another program. Quit it (or wait a minute) and try again.`
            : `Authorization callback server error: ${err.message}`
        )
      );
    });

    server.listen(port, '127.0.0.1', () => {
      console.log(`[PluginOAuth2] callback server listening on http://127.0.0.1:${port}${pathname}`);
    });

    armTimeout();
    activeFlows.set(req.flowKey, {
      server,
      reject: settleReject,
      resetTimeout: armTimeout,
      authUrl,
      request: req,
    });

    openExternal(authUrl).catch((err: unknown) => {
      // Browser failing to open is not fatal — the panel offers the copy-link
      // fallback via getPendingAuthorizeUrl().
      console.warn('[PluginOAuth2] shell.openExternal failed (copy-link fallback available):', err);
    });
  });
}
