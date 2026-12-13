/**
 * S-610: the sign-in loopback listener, over REAL HTTP on 127.0.0.1 with an OS-assigned port (port 0),
 * a fake clock and a mocked token exchange. Nothing here contacts an auth service.
 *
 * The bug: an existing-account sign-in through Clerk's emailed code came back to /callback after the
 * one-shot 2-minute listener had closed (dead page). These pin: the listener stays up through a
 * multi-minute email-code step; only the active flow's state completes; late / superseded / cancelled /
 * unknown callbacks get a plain page, never touch the active flow, and tell the app (Try again).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as http from 'http';
import { AuthFlowEndedError, LateCallbackReason, LoopbackCallbackHost, LoopbackTimers, escapeHtml } from '../loopback-callback';

/** A manual clock for the host's timers. */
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

const MIN = 60_000;
const TIMEOUT = 15 * MIN;
const LINGER = 10 * MIN;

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

/** True when something accepts TCP connections on the port. */
function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
  });
}

describe('LoopbackCallbackHost (S-610)', () => {
  let clock: FakeClock;
  let exchange: jest.Mock<(code: string, verifier: string) => Promise<string>>;
  let late: LateCallbackReason[];
  let failed: string[];
  let host: LoopbackCallbackHost;

  beforeEach(() => {
    clock = new FakeClock();
    exchange = jest.fn(async (code: string) => `token-for-${code}`);
    late = [];
    failed = [];
    host = new LoopbackCallbackHost({
      port: 0,
      flowTimeoutMs: TIMEOUT,
      lingerMs: LINGER,
      exchange,
      timers: clock,
      onLateCallback: (r) => late.push(r),
      onCallbackFailed: (c) => failed.push(c),
    });
  });

  afterEach(async () => {
    await host.close();
  });

  it('binds 127.0.0.1 on an OS-assigned port (never a fixed one in tests)', async () => {
    const flow = await host.begin('s1', 'v1');
    flow.token.catch(() => undefined);
    const port = host.port();
    expect(port).not.toBeNull();
    expect(port).not.toBe(43110);
    expect(port! >= 9998 && port! <= 10010).toBe(false);
    expect([7655, 19100]).not.toContain(port);
  });

  it('stays up through a 12-minute email-code step, then the valid callback signs in', async () => {
    const flow = await host.begin('state-A', 'verifier-A');
    const port = host.port()!;
    clock.advance(12 * MIN); // the user goes to their inbox, copies the code, types it
    expect(host.isListening()).toBe(true);
    expect(await reachable(port)).toBe(true);

    const res = await get(port, '/callback?code=c-1&state=state-A');
    expect(res.status).toBe(200);
    expect(res.body).toContain('Signed in');
    await expect(flow.token).resolves.toBe('token-for-c-1');
    expect(exchange).toHaveBeenCalledWith('c-1', 'verifier-A');
    // the page never echoes the code or the state
    expect(res.body).not.toContain('c-1');
    expect(res.body).not.toContain('state-A');
  });

  it('a callback after the timeout gets the "expired" page, and the app is told (Try again)', async () => {
    const flow = await host.begin('state-A', 'v');
    const port = host.port()!;
    clock.advance(TIMEOUT + 1);
    await expect(flow.token).rejects.toMatchObject({ reason: 'expired' });
    expect(failed).toContain('callback_timeout');

    // The listener lingers: the late browser is answered, not "site can't be reached".
    const res = await get(port, '/callback?code=c-late&state=state-A');
    expect(res.status).toBe(410);
    expect(res.body).toContain('This sign-in link expired');
    expect(res.body).toContain('Return to Signals &#38; Sorcery Studio');
    expect(exchange).not.toHaveBeenCalled();
    expect(late).toEqual(['expired']);
  });

  it('closes the listener after the linger window', async () => {
    const flow = await host.begin('state-A', 'v');
    flow.token.catch(() => undefined);
    const port = host.port()!;
    clock.advance(TIMEOUT + 1);
    expect(host.isListening()).toBe(true);
    clock.advance(LINGER + 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(host.isListening()).toBe(false);
    expect(await reachable(port)).toBe(false);
  });

  it('a second Sign in supersedes the first: same listener, old tab gets the "replaced" page', async () => {
    const first = await host.begin('state-OLD', 'v-old');
    const port = host.port()!;
    const second = await host.begin('state-NEW', 'v-new');
    // the listener was never closed between the two
    expect(host.port()).toBe(port);
    await expect(first.token).rejects.toMatchObject({ reason: 'superseded' });
    await expect(first.token).rejects.toBeInstanceOf(AuthFlowEndedError);

    const old = await get(port, '/callback?code=c-old&state=state-OLD');
    expect(old.status).toBe(410);
    expect(old.body).toContain('This sign-in link was replaced');
    expect(exchange).not.toHaveBeenCalled();
    expect(late).toEqual(['superseded']);

    // the newer flow is untouched and still completes
    const ok = await get(port, '/callback?code=c-new&state=state-NEW');
    expect(ok.status).toBe(200);
    await expect(second.token).resolves.toBe('token-for-c-new');
  });

  it('an unknown state never kills the active flow (the old code rejected it as a CSRF failure)', async () => {
    const flow = await host.begin('state-A', 'v');
    const port = host.port()!;
    const res = await get(port, '/callback?code=c-x&state=never-issued');
    expect(res.status).toBe(400);
    expect(res.body).toContain('expired or was replaced');
    expect(late).toEqual(['unknown']);
    expect(exchange).not.toHaveBeenCalled();
    expect(host.activeState()).toBe('state-A');

    const ok = await get(port, '/callback?code=c-1&state=state-A');
    expect(ok.status).toBe(200);
    await expect(flow.token).resolves.toBe('token-for-c-1');
  });

  it('a callback with no state at all is "unknown" too', async () => {
    const flow = await host.begin('state-A', 'v');
    flow.token.catch(() => undefined);
    const res = await get(host.port()!, '/callback?code=c-x');
    expect(res.status).toBe(400);
    expect(host.activeState()).toBe('state-A');
  });

  it('a cancelled flow\'s tab gets the "cancelled" page', async () => {
    const flow = await host.begin('state-A', 'v');
    const port = host.port()!;
    flow.cancel();
    await expect(flow.token).rejects.toMatchObject({ reason: 'cancelled' });
    const res = await get(port, '/callback?code=c&state=state-A');
    expect(res.body).toContain('This sign-in was cancelled');
    expect(late).toEqual(['cancelled']);
  });

  it('a refresh after success says "already signed in", never re-runs the exchange, no app notice', async () => {
    const flow = await host.begin('state-A', 'v');
    const port = host.port()!;
    await get(port, '/callback?code=c-1&state=state-A');
    await flow.token;
    const again = await get(port, '/callback?code=c-1&state=state-A');
    expect(again.status).toBe(410);
    expect(again.body).toContain('Already signed in');
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(late).toEqual([]);
  });

  it('an OAuth error param fails the flow with a plain, escaped page', async () => {
    const flow = await host.begin('state-A', 'v');
    const res = await get(host.port()!, `/callback?state=state-A&error=${encodeURIComponent('<script>x</script>')}`);
    expect(res.status).toBe(400);
    expect(res.body).toContain('Sign-in did not finish');
    expect(res.body).not.toContain('<script>x</script>');
    expect(res.body).toContain(escapeHtml('<script>x</script>'));
    await expect(flow.token).rejects.toMatchObject({ reason: 'failed' });
  });

  it('a failed token exchange fails the flow; the page does not echo the code', async () => {
    exchange.mockRejectedValueOnce(new Error('Token exchange failed: 400 - invalid_grant'));
    const flow = await host.begin('state-A', 'v');
    const res = await get(host.port()!, '/callback?code=secret-code&state=state-A');
    expect(res.status).toBe(500);
    expect(res.body).not.toContain('secret-code');
    await expect(flow.token).rejects.toThrow('Token exchange failed');
  });

  it('resetTimeout ("Copy login link") re-arms the flow timeout', async () => {
    const flow = await host.begin('state-A', 'v');
    clock.advance(TIMEOUT - MIN);
    flow.resetTimeout();
    clock.advance(TIMEOUT - MIN);
    expect(host.activeState()).toBe('state-A');
    clock.advance(MIN + 1);
    await expect(flow.token).rejects.toMatchObject({ reason: 'expired' });
  });

  it('a new flow during the linger reuses the listener and cancels the close', async () => {
    const first = await host.begin('s1', 'v');
    first.token.catch(() => undefined);
    const port = host.port()!;
    clock.advance(TIMEOUT + 1); // s1 expired, linger starts
    const second = await host.begin('s2', 'v2');
    clock.advance(LINGER + 1); // the old linger must not close the listener under s2
    expect(host.isListening()).toBe(true);
    const ok = await get(port, '/callback?code=c2&state=s2');
    expect(ok.status).toBe(200);
    await expect(second.token).resolves.toBe('token-for-c2');
  });

  it('answers non-callback paths with 404 without touching the flow', async () => {
    const flow = await host.begin('state-A', 'v');
    flow.token.catch(() => undefined);
    const res = await get(host.port()!, '/favicon.ico');
    expect(res.status).toBe(404);
    expect(host.activeState()).toBe('state-A');
  });

  it('a port already in use rejects begin() cleanly (no crash) and leaves no flow', async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const busyPort = (blocker.address() as { port: number }).port;
    const busy = new LoopbackCallbackHost({ port: busyPort, flowTimeoutMs: TIMEOUT, lingerMs: LINGER, exchange, timers: clock, onCallbackFailed: (c) => failed.push(c) });
    await expect(busy.begin('s', 'v')).rejects.toThrow(/login port .* is in use/);
    expect(failed).toContain('port_in_use');
    expect(busy.activeState()).toBeNull();
    await new Promise<void>((r) => blocker.close(() => r()));
  });
});
