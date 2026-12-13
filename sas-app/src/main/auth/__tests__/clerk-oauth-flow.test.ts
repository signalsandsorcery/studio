/**
 * OAuth flow tests: startOAuthFlow over the shared loopback listener (S-610), with REAL HTTP on
 * 127.0.0.1:<OS-assigned port>, a fake clock and a mocked Clerk token exchange (global fetch).
 *
 * Earlier regression guards kept here:
 *  - a completed login fires no phantom `callback_timeout` analytics event,
 *  - a failed `shell.openExternal` does not leave a flow pending,
 *  - a new flow replaces a zombie predecessor without a port conflict.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as http from 'http';
import type { LoopbackCallbackHost, LoopbackTimers } from '../loopback-callback';

const mockOpenExternal = jest.fn<(url: string) => Promise<void>>();
jest.mock('electron', () => ({
  shell: { openExternal: mockOpenExternal },
}));

const mockTrackAuthCallbackFailed = jest.fn();
const mockTrackAuthCallbackReceived = jest.fn();
const mockTrackAuthBrowserOpened = jest.fn();
jest.mock('../../services/analytics', () => ({
  trackAuthBrowserOpened: (...args: unknown[]) => mockTrackAuthBrowserOpened(...args),
  trackAuthCallbackFailed: (...args: unknown[]) => mockTrackAuthCallbackFailed(...args),
  trackAuthCallbackReceived: (...args: unknown[]) => mockTrackAuthCallbackReceived(...args),
  trackAuthTokenExchangeFailed: jest.fn(),
  trackAuthTokenExchangeSuccess: jest.fn(),
}));

jest.mock('../funnel-id', () => ({
  getOrCreateFunnelId: () => 'funnel-test',
  getFunnelId: () => 'funnel-test',
}));

jest.mock('../token-storage', () => ({
  getToken: jest.fn(),
  getTokenExpiry: jest.fn(),
  getRefreshToken: jest.fn(),
  storeToken: jest.fn(),
  storeRefreshToken: jest.fn(),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

import {
  startOAuthFlow,
  cancelOAuthFlow,
  getPendingAuthUrl,
  createDefaultLoopbackHost,
  setLateCallbackListener,
  __setLoopbackHostForTests,
  AUTH_CALLBACK_TIMEOUT_MS,
  LOOPBACK_PORT,
} from '../clerk-oauth';

class FakeClock implements LoopbackTimers {
  now = 0;
  private seq = 0;
  private readonly pending = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.pending.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.pending.delete(h as number);
  }
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
  }
}

function get(port: number, pathAndQuery: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathAndQuery, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
  });
}

/** Wait until openExternal was called n times (startOAuthFlow awaits the listener first). */
async function opened(n: number): Promise<string> {
  for (let i = 0; i < 200 && mockOpenExternal.mock.calls.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  return mockOpenExternal.mock.calls[n - 1][0];
}

function stateOf(authUrl: string): string {
  const state = new URL(authUrl).searchParams.get('state');
  if (!state) throw new Error('no state param in auth URL');
  return state;
}

function tokenResponse(idToken: string): unknown {
  return { ok: true, json: jest.fn().mockResolvedValue({ id_token: idToken } as never) };
}

describe('clerk-oauth flow over the loopback listener (S-610)', () => {
  let clock: FakeClock;
  let host: LoopbackCallbackHost;
  let port: () => number;
  let late: string[];

  beforeEach(() => {
    jest.clearAllMocks();
    mockOpenExternal.mockResolvedValue(undefined);
    clock = new FakeClock();
    host = createDefaultLoopbackHost({ port: 0, timers: clock });
    __setLoopbackHostForTests(host);
    port = (): number => host.port() as number;
    late = [];
    setLateCallbackListener((r) => late.push(r));
  });

  afterEach(async () => {
    cancelOAuthFlow();
    setLateCallbackListener(null);
    await host.close();
    __setLoopbackHostForTests(null);
  });

  it('production keeps the fixed port 43110 (the gateway default) and a 15-minute flow timeout', () => {
    expect(LOOPBACK_PORT).toBe(43110);
    expect(AUTH_CALLBACK_TIMEOUT_MS).toBe(15 * 60_000);
  });

  it('the auth URL redirects to the fixed loopback callback and carries the state', async () => {
    const flow = startOAuthFlow();
    flow.catch(() => undefined);
    const url = new URL(await opened(1));
    expect(url.searchParams.get('redirect_url')).toBe('http://127.0.0.1:43110/callback');
    expect(url.searchParams.get('state')).toBeTruthy();
  });

  it('slow existing-account sign-in: the callback 14 minutes later still signs in', async () => {
    mockFetch.mockResolvedValue(tokenResponse('tok-1') as never);
    const flow = startOAuthFlow();
    const state = stateOf(await opened(1));
    clock.advance(14 * 60_000); // email-code step
    const res = await get(port(), `/callback?code=test-code&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(200);
    await expect(flow).resolves.toBe('tok-1');
    // no phantom timeout after success
    clock.advance(60 * 60_000);
    expect(mockTrackAuthCallbackFailed).not.toHaveBeenCalledWith('callback_timeout');
    expect(mockTrackAuthCallbackReceived).toHaveBeenCalledTimes(1);
    expect(mockTrackAuthBrowserOpened).toHaveBeenCalledTimes(1);
  });

  it('times out after 15 minutes; the late browser gets the expired page and the app hears it', async () => {
    const flow = startOAuthFlow();
    const state = stateOf(await opened(1));
    clock.advance(AUTH_CALLBACK_TIMEOUT_MS + 1);
    await expect(flow).rejects.toMatchObject({ reason: 'expired' });
    expect(mockTrackAuthCallbackFailed).toHaveBeenCalledWith('callback_timeout');
    const res = await get(port(), `/callback?code=late&state=${encodeURIComponent(state)}`);
    expect(res.body).toContain('This sign-in link expired');
    expect(late).toEqual(['expired']);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a second Sign in supersedes the first; the first tab gets the replaced page, the second signs in', async () => {
    mockFetch.mockResolvedValue(tokenResponse('tok-2') as never);
    const first = startOAuthFlow();
    first.catch(() => undefined);
    const s1 = stateOf(await opened(1));
    const second = startOAuthFlow();
    const s2 = stateOf(await opened(2));
    expect(s2).not.toBe(s1);
    await expect(first).rejects.toMatchObject({ reason: 'superseded' });

    const old = await get(port(), `/callback?code=c-old&state=${encodeURIComponent(s1)}`);
    expect(old.body).toContain('This sign-in link was replaced');
    expect(late).toEqual(['superseded']);
    const ok = await get(port(), `/callback?code=c-new&state=${encodeURIComponent(s2)}`);
    expect(ok.status).toBe(200);
    await expect(second).resolves.toBe('tok-2');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('getPendingAuthUrl returns the auth URL during a flow and re-arms the timeout', async () => {
    const flow = startOAuthFlow();
    const authUrl = await opened(1);
    clock.advance(AUTH_CALLBACK_TIMEOUT_MS - 60_000);
    expect(getPendingAuthUrl()).toBe(authUrl); // re-arms to a fresh 15 minutes
    clock.advance(AUTH_CALLBACK_TIMEOUT_MS - 60_000);
    expect(mockTrackAuthCallbackFailed).not.toHaveBeenCalledWith('callback_timeout');
    clock.advance(60_001);
    await expect(flow).rejects.toMatchObject({ reason: 'expired' });
    expect(getPendingAuthUrl()).toBeNull();
  });

  it('cancelOAuthFlow rejects the flow as cancelled and is idempotent', async () => {
    const flow = startOAuthFlow();
    await opened(1);
    cancelOAuthFlow();
    cancelOAuthFlow();
    await expect(flow).rejects.toMatchObject({ reason: 'cancelled' });
  });

  it('a browser that fails to open ends the flow (no pending flow left behind)', async () => {
    mockOpenExternal.mockRejectedValue(new Error('spawn failed'));
    await expect(startOAuthFlow()).rejects.toThrow(/Could not open your browser/);
    expect(host.activeState()).toBeNull();
    expect(getPendingAuthUrl()).toBeNull();
    expect(mockTrackAuthBrowserOpened).not.toHaveBeenCalled();
  });

  it('never logs the authorization code, the state or the token', async () => {
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logs.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
      })
    );
    try {
      mockFetch.mockResolvedValue(tokenResponse('tok-secret') as never);
      const flow = startOAuthFlow();
      const state = stateOf(await opened(1));
      await get(port(), `/callback?code=code-secret&state=${encodeURIComponent(state)}`);
      await flow;
      const all = logs.join('\n');
      expect(all).not.toContain('code-secret');
      expect(all).not.toContain('code=');
      expect(all).not.toContain(state);
      expect(all).not.toContain('tok-secret');
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
