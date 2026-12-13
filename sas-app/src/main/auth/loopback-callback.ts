/**
 * S-610: the OAuth loopback callback listener, kept alive for the WHOLE sign-in flow.
 *
 * The bug: the listener was one-shot per attempt with a 2-minute timeout. Signing in with an existing
 * account through Clerk's emailed verification code easily takes longer (open the mail, copy the code),
 * so the browser came back to http://127.0.0.1:43110/callback after the listener had closed: "site can't
 * be reached", a dead page, and the app silently back at its Sign-in button.
 *
 * The rules here:
 *  - ONE listener (the production port is fixed: 43110, the gateway's default redirect) shared by every
 *    flow. A new flow first makes sure the listener is up, THEN registers itself and retires the previous
 *    flow as "superseded": there is never a moment with nothing listening, and two flows never fight over
 *    the port.
 *  - A flow waits `flowTimeoutMs` (minutes: a slow user going through the email code is normal).
 *  - Every callback is matched on `state`. Only the active flow's state can complete a sign-in. A late
 *    callback (expired), one for a superseded or cancelled flow, or one for a state this app never issued
 *    gets a plain browser page saying what happened and NEVER touches the active flow; the app is told
 *    (onLateCallback) so it can offer "Try again" (D-872: never a silent failure or a dead page).
 *  - After the last flow ends the listener lingers (`lingerMs`) so a late browser still gets that page,
 *    then closes.
 *  - The code, the state and tokens are never logged or stored; pages never echo them.
 */
import * as http from 'http';

/** How a flow ended. */
export type FlowEndReason = 'completed' | 'expired' | 'superseded' | 'cancelled' | 'failed';
/** What a callback that did not belong to the active flow was for. */
export type LateCallbackReason = Exclude<FlowEndReason, 'completed'> | 'unknown';

/** The error a flow's token promise rejects with. `reason` tells the app why (no code or token in it). */
export class AuthFlowEndedError extends Error {
  readonly reason: FlowEndReason;
  constructor(reason: FlowEndReason, message: string) {
    super(message);
    this.name = 'AuthFlowEndedError';
    this.reason = reason;
  }
}

/** Timer seam (tests drive a fake clock). */
export interface LoopbackTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: LoopbackTimers = {
  setTimeout: (fn: () => void, ms: number): unknown => {
    const h = setTimeout(fn, ms);
    // Never keep the process alive for a sign-in timer.
    h.unref?.();
    return h;
  },
  clearTimeout: (h: unknown): void => clearTimeout(h as NodeJS.Timeout),
};

export interface LoopbackCallbackHostOptions {
  /** 43110 in production (the gateway's default redirect); 0 (OS-assigned) in tests. */
  port: number;
  /** How long one flow waits for its callback. */
  flowTimeoutMs: number;
  /** How long the listener stays up after the last flow ended, to answer late browsers. */
  lingerMs: number;
  /** Exchange the authorization code for a token (PKCE). */
  exchange: (code: string, codeVerifier: string) => Promise<string>;
  /** A callback arrived that is not the active flow's (late, superseded, cancelled, failed, unknown). */
  onLateCallback?: (reason: LateCallbackReason) => void;
  /** Analytics: the active flow's callback fired. */
  onCallbackReceived?: () => void;
  /** Analytics: a failure category (never carries a code or state). */
  onCallbackFailed?: (category: string) => void;
  timers?: LoopbackTimers;
  /** How many retired states to remember for the late page (bounded). */
  rememberStates?: number;
}

/** A pending sign-in flow. */
export interface PendingAuthFlow {
  readonly state: string;
  /** Resolves with the token; rejects with AuthFlowEndedError (or the listen error). */
  readonly token: Promise<string>;
  /** Re-arm the flow timeout (the "Copy login link" path). */
  resetTimeout(): void;
  /** End the flow as cancelled (no-op once it ended). */
  cancel(): void;
}

interface FlowRecord {
  state: string;
  codeVerifier: string;
  phase: 'waiting' | 'exchanging' | 'ended';
  timeout: unknown;
  resolve: (token: string) => void;
  reject: (err: Error) => void;
}

const ENDED_MESSAGE: Record<FlowEndReason, string> = {
  completed: 'Sign-in completed.',
  expired: 'Sign-in timed out: the browser did not come back in time. Click Try again to sign in.',
  superseded: 'This sign-in was replaced by a newer one.',
  cancelled: 'Sign-in cancelled.',
  failed: 'Sign-in failed.',
};

/** Escape text for the HTML pages (the OAuth `error` param is attacker-controllable). */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c: string): string => `&#${c.charCodeAt(0)};`);
}

const PAGE_STYLE = `body{font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;background:#22272e;color:#e6edf3;text-align:center}h1{margin-bottom:10px;font-size:24px;font-weight:600}p{margin:5px;color:#9198a1;font-size:14px;max-width:520px}.ok{color:#3fb950;font-size:48px;margin-bottom:16px}.bad{color:#f85149;font-size:48px;margin-bottom:16px}.warn{color:#d29922;font-size:48px;margin-bottom:16px}`;
const FAVICON = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='20' fill='%2322272e'/%3E%3Ctext x='50' y='70' font-family='Georgia,serif' font-size='60' fill='%23adbac7' text-anchor='middle' font-style='italic'%3ES%26S%3C/text%3E%3C/svg%3E`;

/** One HTML page. `lines` are plain text (escaped here). */
export function callbackPage(kind: 'ok' | 'bad' | 'warn', title: string, lines: string[], autoClose = false): string {
  const icon = kind === 'ok' ? '✓' : kind === 'bad' ? '✗' : '!';
  const body = lines.map((l: string): string => `<p>${escapeHtml(l)}</p>`).join('');
  const close = autoClose ? '<script>setTimeout(function(){window.close();},500);</script>' : '';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escapeHtml(title)}</title><link rel="icon" type="image/svg+xml" href="${FAVICON}"><style>${PAGE_STYLE}</style></head><body><div class="${kind}">${icon}</div><h1>${escapeHtml(title)}</h1>${body}${close}</body></html>`;
}

const APP = 'Signals & Sorcery Studio';
/** The browser page for a callback that does not belong to the active flow. */
export function latePage(reason: LateCallbackReason | 'completed'): { status: number; html: string } {
  switch (reason) {
    case 'completed':
      return { status: 410, html: callbackPage('ok', 'Already signed in', [`This sign-in already finished. Return to ${APP}.`, 'You can close this window.']) };
    case 'expired':
      return { status: 410, html: callbackPage('warn', 'This sign-in link expired', [`The app stopped waiting for this sign-in. Return to ${APP} and click Try again.`, 'You can close this window.']) };
    case 'superseded':
      return { status: 410, html: callbackPage('warn', 'This sign-in link was replaced', [`A newer sign-in was started, so this one no longer counts. Return to ${APP} and finish the newest sign-in, or click Try again.`, 'You can close this window.']) };
    case 'cancelled':
      return { status: 410, html: callbackPage('warn', 'This sign-in was cancelled', [`Return to ${APP} and click Try again to sign in.`, 'You can close this window.']) };
    case 'failed':
      return { status: 410, html: callbackPage('warn', 'This sign-in link already failed', [`Return to ${APP} and click Try again.`, 'You can close this window.']) };
    case 'unknown':
    default:
      return { status: 400, html: callbackPage('warn', 'This sign-in link expired or was replaced', [`${APP} is not waiting for this sign-in. Return to ${APP} and click Try again.`, 'You can close this window.']) };
  }
}

export class LoopbackCallbackHost {
  private readonly opts: LoopbackCallbackHostOptions;
  private readonly timers: LoopbackTimers;
  private server: http.Server | null = null;
  private listening: Promise<void> | null = null;
  private active: FlowRecord | null = null;
  private readonly retired = new Map<string, FlowEndReason>();
  private linger: unknown = null;

  constructor(opts: LoopbackCallbackHostOptions) {
    this.opts = opts;
    this.timers = opts.timers ?? realTimers;
  }

  /** The bound port (null while nothing listens). */
  port(): number | null {
    const addr = this.server?.address();
    return addr && typeof addr === 'object' ? addr.port : null;
  }

  isListening(): boolean {
    return this.server?.listening === true;
  }

  /** The active flow's state (null when none). */
  activeState(): string | null {
    return this.active?.state ?? null;
  }

  /**
   * Start a flow. Resolves once the listener is UP and the flow is registered; only then is the previous
   * flow retired as superseded (its browser tab gets the "replaced" page if it comes back).
   */
  async begin(state: string, codeVerifier: string): Promise<PendingAuthFlow> {
    await this.ensureListening();
    this.cancelLinger();
    let resolve!: (token: string) => void;
    let reject!: (err: Error) => void;
    const token = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A flow can end before anyone awaits it (a callback answered first): never an unhandled rejection.
    token.catch(() => undefined);
    const rec: FlowRecord = { state, codeVerifier, phase: 'waiting', timeout: null, resolve, reject };
    const previous = this.active;
    this.active = rec;
    if (previous) this.end(previous, 'superseded');
    this.arm(rec);
    return {
      state,
      token,
      resetTimeout: (): void => {
        if (rec.phase === 'waiting') this.arm(rec);
      },
      cancel: (): void => this.end(rec, 'cancelled'),
    };
  }

  /** Cancel the active flow, if any. */
  cancelActive(): void {
    if (this.active) this.end(this.active, 'cancelled');
  }

  /** Close the listener now (app quit, tests). The active flow ends as cancelled. */
  async close(): Promise<void> {
    this.cancelActive();
    this.cancelLinger();
    await this.closeServer();
  }

  private arm(rec: FlowRecord): void {
    if (rec.timeout !== null) this.timers.clearTimeout(rec.timeout);
    rec.timeout = this.timers.setTimeout(() => {
      if (rec.phase !== 'waiting') return;
      this.opts.onCallbackFailed?.('callback_timeout');
      this.end(rec, 'expired');
    }, this.opts.flowTimeoutMs);
  }

  /** End a flow once: remember its state, settle its promise, start the linger when it was the last. */
  private end(rec: FlowRecord, reason: FlowEndReason, value?: string | Error): void {
    if (rec.phase === 'ended') return;
    rec.phase = 'ended';
    if (rec.timeout !== null) this.timers.clearTimeout(rec.timeout);
    rec.timeout = null;
    this.remember(rec.state, reason);
    if (this.active === rec) {
      this.active = null;
      this.scheduleLinger();
    }
    if (reason === 'completed' && typeof value === 'string') rec.resolve(value);
    else rec.reject(value instanceof Error ? value : new AuthFlowEndedError(reason, ENDED_MESSAGE[reason]));
  }

  private remember(state: string, reason: FlowEndReason): void {
    this.retired.delete(state);
    this.retired.set(state, reason);
    const cap = this.opts.rememberStates ?? 20;
    while (this.retired.size > cap) {
      const oldest = this.retired.keys().next().value as string;
      this.retired.delete(oldest);
    }
  }

  private scheduleLinger(): void {
    this.cancelLinger();
    this.linger = this.timers.setTimeout(() => {
      this.linger = null;
      if (!this.active) void this.closeServer();
    }, this.opts.lingerMs);
  }

  private cancelLinger(): void {
    if (this.linger !== null) this.timers.clearTimeout(this.linger);
    this.linger = null;
  }

  private ensureListening(): Promise<void> {
    if (this.server && this.listening) return this.listening;
    const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
      void this.handle(req, res);
    });
    this.server = server;
    this.listening = new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        this.opts.onCallbackFailed?.(err.code === 'EADDRINUSE' ? 'port_in_use' : 'server_error');
        if (this.server === server) {
          this.server = null;
          this.listening = null;
        }
        reject(
          new Error(
            err.code === 'EADDRINUSE'
              ? `The login port (127.0.0.1:${this.opts.port}) is in use by another program. Quit it (or wait a minute) and try again.`
              : `Login callback server error: ${err.message}`
          )
        );
      };
      server.once('error', onError);
      server.listen(this.opts.port, '127.0.0.1', () => {
        server.off('error', onError);
        // A later socket error must not crash the main process.
        server.on('error', (e: Error) => console.warn('[Auth] callback listener error:', e.message));
        console.log(`[Auth] Sign-in callback listener up on 127.0.0.1:${this.port() ?? this.opts.port}`);
        resolve();
      });
    });
    return this.listening;
  }

  private closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listening = null;
    if (!server) return Promise.resolve();
    return new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        // close() only stops NEW connections; a browser keep-alive would pin the port.
        server.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  }

  private send(res: http.ServerResponse, status: number, html: string): void {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsed.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const state = parsed.searchParams.get('state');
    const code = parsed.searchParams.get('code');
    const error = parsed.searchParams.get('error');
    const rec = this.active;

    if (!rec || !state || state !== rec.state) {
      // Not the active flow: late, superseded, cancelled, or never ours. The active flow is untouched.
      const known = state ? this.retired.get(state) : undefined;
      const reason: LateCallbackReason | 'completed' = known ?? 'unknown';
      this.opts.onCallbackFailed?.(`late_${reason}`);
      const page = latePage(reason);
      this.send(res, page.status, page.html);
      // The app offers "Try again" (a refresh of an already-finished sign-in needs nothing).
      if (reason !== 'completed') this.opts.onLateCallback?.(reason);
      return;
    }

    if (rec.phase === 'exchanging') {
      this.send(res, 409, callbackPage('warn', 'Signing in…', [`This sign-in is already being finished. Return to ${APP}.`]));
      return;
    }

    this.opts.onCallbackReceived?.();

    if (error) {
      // Explicit OAuth error (e.g. access_denied). Plain words; the raw value is escaped.
      this.opts.onCallbackFailed?.(error.slice(0, 64));
      this.send(res, 400, callbackPage('bad', 'Sign-in did not finish', [`The sign-in service answered: ${error.slice(0, 200)}`, `Return to ${APP} and click Try again.`]));
      this.end(rec, 'failed', new AuthFlowEndedError('failed', `Sign-in did not finish (${error.slice(0, 200)}). Click Try again.`));
      return;
    }
    if (!code) {
      this.opts.onCallbackFailed?.('no_code');
      this.send(res, 400, callbackPage('bad', 'Sign-in did not finish', ['No authorization code came back.', `Return to ${APP} and click Try again.`]));
      this.end(rec, 'failed', new AuthFlowEndedError('failed', 'No authorization code came back. Click Try again.'));
      return;
    }

    rec.phase = 'exchanging';
    if (rec.timeout !== null) this.timers.clearTimeout(rec.timeout);
    rec.timeout = null;
    try {
      const token = await this.opts.exchange(code, rec.codeVerifier);
      if (this.active !== rec) {
        // Superseded or cancelled while the exchange ran: the newer flow wins, this token is dropped.
        const page = latePage(this.retired.get(rec.state) ?? 'superseded');
        this.send(res, page.status, page.html);
        return;
      }
      this.send(res, 200, callbackPage('ok', 'Signed in', [`Close this page and return to ${APP}.`], true));
      this.end(rec, 'completed', token);
    } catch (err) {
      console.error('[Auth] Token exchange failed:', err instanceof Error ? err.message : String(err));
      this.send(res, 500, callbackPage('bad', 'Sign-in did not finish', ['The app could not finish signing in (token exchange failed).', `Return to ${APP} and click Try again.`]));
      if (this.active === rec) {
        rec.phase = 'waiting';
        this.end(rec, 'failed', err instanceof Error ? err : new Error(String(err)));
      }
    }
  }
}
