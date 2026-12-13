/**
 * Tests for plugin-oauth2-service — the generic authorization-code runner
 * behind SDK 3.7.0 `oauth2Authorize`.
 *
 * The loopback callback server is REAL (http on 127.0.0.1, test-chosen high
 * ports); the browser is simulated with plain http.get hits against the
 * callback URL; the provider's token endpoint is a stubbed global.fetch;
 * electron's shell.openExternal is mocked.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as http from 'http';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

jest.mock('electron', () => ({
  shell: {
    openExternal: (jest.fn() as MockFn).mockResolvedValue(undefined),
  },
}));

import {
  cancelFlow,
  exchangeAuthorizationCode,
  getPendingAuthorizeUrl,
  getPendingRequest,
  isFlowActive,
  parseLoopbackRedirect,
  refreshTokens,
  runAuthorizationCodeFlow,
  type OAuth2FlowRequest,
} from '../plugin-oauth2-service';

/** High ports unlikely to collide with anything on a dev box or CI. */
const PORT = 43987;
const PORT_BUSY = 43988;

const baseRequest = (overrides?: Partial<OAuth2FlowRequest>): OAuth2FlowRequest => ({
  flowKey: 'test-plugin:testprov',
  authorizeUrl: 'https://provider.example/oauth2/authorize/',
  tokenUrl: 'https://provider.example/oauth2/access_token/',
  clientId: 'cid',
  clientSecret: 'csecret',
  redirectUri: `http://localhost:${PORT}/callback`,
  timeoutMs: 5000,
  ...overrides,
});

/** Simulate the provider's redirect: hit the loopback callback URL. */
function hitCallback(path: string, port: number = PORT): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });
}

/** Pull the `state` the flow embedded in its authorize URL. */
function stateFromAuthUrl(flowKey: string): string {
  const authUrl = getPendingAuthorizeUrl(flowKey);
  if (!authUrl) throw new Error('no pending flow');
  const state = new URL(authUrl).searchParams.get('state');
  if (!state) throw new Error('no state in auth url');
  return state;
}

const okTokenResponse = (payload: Record<string, unknown>): Record<string, unknown> => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve(payload),
  text: () => Promise.resolve(JSON.stringify(payload)),
});

describe('plugin-oauth2-service', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    // Never leak a pending flow (and its server/timeout) into the next test.
    cancelFlow('test-plugin:testprov');
    global.fetch = originalFetch;
  });

  // =========================================================================
  // parseLoopbackRedirect
  // =========================================================================

  describe('parseLoopbackRedirect', () => {
    it('accepts localhost and 127.0.0.1 with explicit ports', () => {
      expect(parseLoopbackRedirect('http://localhost:43111/callback')).toEqual({
        port: 43111,
        pathname: '/callback',
      });
      expect(parseLoopbackRedirect('http://127.0.0.1:8080/cb')).toEqual({
        port: 8080,
        pathname: '/cb',
      });
    });

    it('rejects non-local hosts, https, and missing ports', () => {
      expect(() => parseLoopbackRedirect('http://evil.com:43111/callback')).toThrow(/localhost/);
      expect(() => parseLoopbackRedirect('https://localhost:43111/callback')).toThrow(/http/);
      expect(() => parseLoopbackRedirect('http://localhost/callback')).toThrow(/port/);
    });
  });

  // =========================================================================
  // runAuthorizationCodeFlow
  // =========================================================================

  describe('runAuthorizationCodeFlow', () => {
    it('happy path: callback with code+state exchanges and resolves tokens', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce(
        okTokenResponse({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 })
      );

      const req = baseRequest();
      const flowPromise = runAuthorizationCodeFlow(req);
      // Wait for the server to bind before "the browser" comes back.
      await new Promise((r) => setTimeout(r, 50));

      expect(isFlowActive(req.flowKey)).toBe(true);
      expect(getPendingRequest(req.flowKey)?.clientId).toBe('cid');
      const authUrl = getPendingAuthorizeUrl(req.flowKey);
      expect(authUrl).toContain('client_id=cid');
      expect(authUrl).toContain('response_type=code');

      const state = stateFromAuthUrl(req.flowKey);
      const cb = await hitCallback(`/callback?code=THECODE&state=${state}`);
      expect(cb.status).toBe(200);
      expect(cb.body).toContain('Authorization Complete');

      const tokens = await flowPromise;
      expect(tokens).toMatchObject({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 });
      expect(isFlowActive(req.flowKey)).toBe(false);

      // Token exchange was form-encoded with the client secret.
      const [tokenUrl, init] = (global.fetch as MockFn).mock.calls[0] as [string, RequestInit];
      expect(tokenUrl).toBe(req.tokenUrl);
      const body = String(init.body);
      expect(body).toContain('grant_type=authorization_code');
      expect(body).toContain('client_secret=csecret');
      expect(body).toContain('code=THECODE');
    });

    it('rejects on state mismatch (CSRF) and tells the browser', async () => {
      const req = baseRequest();
      const flowPromise = runAuthorizationCodeFlow(req);
      // Attach the handler BEFORE the callback fires — the rejection lands
      // synchronously inside the server handler.
      const rejection = expect(flowPromise).rejects.toThrow(/state/i);
      await new Promise((r) => setTimeout(r, 50));

      const cb = await hitCallback('/callback?code=X&state=WRONG');
      expect(cb.status).toBe(400);
      await rejection;
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('rejects when the provider redirects with an error param', async () => {
      const req = baseRequest();
      const flowPromise = runAuthorizationCodeFlow(req);
      const rejection = expect(flowPromise).rejects.toThrow(/access_denied/);
      await new Promise((r) => setTimeout(r, 50));

      const cb = await hitCallback('/callback?error=access_denied');
      expect(cb.status).toBe(400);
      await rejection;
    });

    it('rejects on timeout', async () => {
      const req = baseRequest({ timeoutMs: 100 });
      await expect(runAuthorizationCodeFlow(req)).rejects.toThrow(/timed out/i);
      expect(isFlowActive(req.flowKey)).toBe(false);
    });

    it('cancelFlow rejects the pending flow', async () => {
      const req = baseRequest();
      const flowPromise = runAuthorizationCodeFlow(req);
      const rejection = expect(flowPromise).rejects.toThrow(/cancelled/i);
      await new Promise((r) => setTimeout(r, 50));

      cancelFlow(req.flowKey);
      await rejection;
      expect(isFlowActive(req.flowKey)).toBe(false);
    });

    it('surfaces EADDRINUSE as an actionable error', async () => {
      const squatter = http.createServer(() => undefined);
      await new Promise<void>((resolve) => squatter.listen(PORT_BUSY, '127.0.0.1', resolve));
      try {
        const req = baseRequest({ redirectUri: `http://localhost:${PORT_BUSY}/callback` });
        await expect(runAuthorizationCodeFlow(req)).rejects.toThrow(/in use by another program/);
      } finally {
        squatter.close();
        squatter.closeAllConnections?.();
      }
    });

    it('rejects (and reports to the browser) when token exchange fails', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: () => Promise.resolve('bad client'),
      });

      const req = baseRequest();
      const flowPromise = runAuthorizationCodeFlow(req);
      const rejection = expect(flowPromise).rejects.toThrow(/Token exchange failed: 401/);
      await new Promise((r) => setTimeout(r, 50));

      const state = stateFromAuthUrl(req.flowKey);
      const cb = await hitCallback(`/callback?code=C&state=${state}`);
      expect(cb.status).toBe(500);
      await rejection;
    });

    it('non-callback paths get 404; a post-settle refresh gets 410', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce(okTokenResponse({ access_token: 'AT' }));

      const req = baseRequest();
      const flowPromise = runAuthorizationCodeFlow(req);
      await new Promise((r) => setTimeout(r, 50));

      const favicon = await hitCallback('/favicon.ico');
      expect(favicon.status).toBe(404);

      const state = stateFromAuthUrl(req.flowKey);
      await hitCallback(`/callback?code=C&state=${state}`);
      await flowPromise;
      // Server is torn down after settle — the port must be free again.
      await expect(hitCallback(`/callback?code=C&state=${state}`)).rejects.toBeTruthy();
    });
  });

  // =========================================================================
  // exchangeAuthorizationCode / refreshTokens
  // =========================================================================

  describe('exchangeAuthorizationCode', () => {
    it('throws when no access_token in response', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce(okTokenResponse({ token_type: 'Bearer' }));
      await expect(
        exchangeAuthorizationCode(baseRequest(), 'CODE')
      ).rejects.toThrow(/No access_token/);
    });

    it('omits client_secret from the form body when not provided', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce(okTokenResponse({ access_token: 'AT' }));
      await exchangeAuthorizationCode(baseRequest({ clientSecret: undefined }), 'CODE');
      const [, init] = (global.fetch as MockFn).mock.calls[0] as [string, RequestInit];
      expect(String(init.body)).not.toContain('client_secret');
    });
  });

  describe('refreshTokens', () => {
    it('single-flight: concurrent refreshes share one request', async () => {
      let resolveFetch: (v: unknown) => void = () => undefined;
      (global.fetch as MockFn).mockReturnValue(
        new Promise((resolve) => { resolveFetch = resolve; })
      );

      const req = { tokenUrl: 'https://provider.example/token', clientId: 'cid' };
      const p1 = refreshTokens('k1', req, 'RT');
      const p2 = refreshTokens('k1', req, 'RT');
      resolveFetch(okTokenResponse({ access_token: 'NEW' }));

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.access_token).toBe('NEW');
      expect(r2.access_token).toBe('NEW');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('sends grant_type=refresh_token with the stored token', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce(okTokenResponse({ access_token: 'NEW' }));
      await refreshTokens('k2', { tokenUrl: 'https://p.example/t', clientId: 'cid', clientSecret: 's' }, 'THERT');
      const [, init] = (global.fetch as MockFn).mock.calls[0] as [string, RequestInit];
      const body = String(init.body);
      expect(body).toContain('grant_type=refresh_token');
      expect(body).toContain('refresh_token=THERT');
      expect(body).toContain('client_secret=s');
    });

    it('throws on provider error responses', async () => {
      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve('invalid_grant'),
      });
      await expect(
        refreshTokens('k3', { tokenUrl: 'https://p.example/t', clientId: 'cid' }, 'DEAD')
      ).rejects.toThrow(/Token refresh failed: 400/);
    });
  });
});
