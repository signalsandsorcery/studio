/**
 * Host-token bridge — auth for the desktop-embedded arranger.
 *
 * When the SPA runs inside the desktop app's ArrangerPanel iframe
 * (`?embed=host` + actually framed), the HOST is the auth authority: the
 * Electron app already holds a gateway-valid Clerk id_token (silently
 * refreshed via the refresh-token grant), and hands it to us over
 * postMessage. No second sign-in, no ClerkJS session in the webview.
 *
 * Protocol (all messages `{type: ...}`):
 *   iframe → parent  'sas-arranger:token-request'   ask for the current token
 *   parent → iframe  'sas-arranger:token' {token}   token string, or null when
 *                                                   the host is signed out
 *   parent → iframe  'sas-arranger:refresh'         host state changed (a push
 *                                                   just sealed) — drop query
 *                                                   caches and refetch
 *   parent → iframe  'sas-arranger:project-context' {documentId, title}
 *                                                   the app's bound project —
 *                                                   the embed follows it (see
 *                                                   lib/projectFollow.ts)
 *   parent → iframe  'sas-arranger:sync-state' {phase, message}
 *                                                   what the host's SYNC
 *                                                   button is doing — the
 *                                                   freshness banner mirrors
 *                                                   it (see lib/hostSync.ts)
 *
 * The request carries nothing sensitive, so it targets '*' (the parent's
 * origin is unknowable from here: file:// when packaged, localhost in dev).
 * The TOKEN travels parent→iframe targeted at this page's exact origin —
 * the sensitive direction is always origin-pinned. We additionally accept
 * token messages only from `event.source === window.parent`.
 *
 * Staleness / logout / identity sync:
 *   - Tokens self-describe expiry (JWT exp); we treat them stale 30s early
 *     and re-request. A scheduled re-request fires ~45s before expiry.
 *   - The host ALSO pushes unprompted whenever its token changes (refresh,
 *     login, logout) — belt and suspenders.
 *   - {token: null} = host signed out → subscribers flip to signed_out and
 *     the app clears cached queries.
 *   - A token whose `sub` differs from the previous one = account switch →
 *     same cache-clearing notification.
 *   - Any gateway 401 calls invalidate() so the next attempt re-requests.
 */

import { createHostProjectStore, type HostProjectStore } from './lib/hostProject';
import { createHostSyncStore, type HostSyncStore } from './lib/hostSync';

export type HostAuthStatus = 'loading' | 'signed_in' | 'signed_out';

export interface HostAuthSnapshot {
  status: HostAuthStatus;
  /** Best-effort identity for the header chip (from id_token claims). */
  email: string | null;
  sub: string | null;
}

interface TokenMessage {
  type?: unknown;
  token?: unknown;
}

const STALE_MARGIN_MS = 30_000;
const REREQUEST_BEFORE_EXPIRY_MS = 45_000;
const REQUEST_TIMEOUT_MS = 3_000;

function decodeClaims(token: string): { exp: number; sub: string | null; email: string | null } {
  try {
    const payload = JSON.parse(
      atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))
    ) as Record<string, unknown>;
    return {
      exp: typeof payload.exp === 'number' ? payload.exp * 1000 : 0,
      sub: typeof payload.sub === 'string' ? payload.sub : null,
      email: typeof payload.email === 'string' ? payload.email : null,
    };
  } catch {
    return { exp: 0, sub: null, email: null };
  }
}

class HostTokenBridge {
  private token: string | null = null;
  private expMs = 0;
  private sub: string | null = null;
  private email: string | null = null;
  /** False until the host has answered at least once — drives 'loading'. */
  private heardFromHost = false;
  private listeners = new Set<() => void>();
  private snapshot: HostAuthSnapshot = { status: 'loading', email: null, sub: null };
  private pendingWaiters: Array<(token: string | null) => void> = [];
  private rerequestTimer: ReturnType<typeof setTimeout> | null = null;

  start(): void {
    window.addEventListener('message', this.onMessage);
    this.request();
  }

  private onMessage = (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    const data = event.data as TokenMessage;
    if (!data || data.type !== 'sas-arranger:token') return;
    const token = typeof data.token === 'string' && data.token.length > 0 ? data.token : null;
    this.accept(token);
  };

  private accept(token: string | null): void {
    this.heardFromHost = true;
    const prevSub = this.sub;
    if (token) {
      const { exp, sub, email } = decodeClaims(token);
      this.token = token;
      this.expMs = exp;
      this.sub = sub;
      this.email = email;
      this.scheduleRerequest();
    } else {
      this.token = null;
      this.expMs = 0;
      this.sub = null;
      this.email = null;
      if (this.rerequestTimer) clearTimeout(this.rerequestTimer);
    }
    const waiters = this.pendingWaiters;
    this.pendingWaiters = [];
    for (const resolve of waiters) resolve(this.token);
    // Identity transitions (sign-out, account switch) must reach subscribers
    // even when the snapshot status is unchanged, so compare sub too.
    this.publish(prevSub);
  }

  private scheduleRerequest(): void {
    if (this.rerequestTimer) clearTimeout(this.rerequestTimer);
    const delay = this.expMs - Date.now() - REREQUEST_BEFORE_EXPIRY_MS;
    if (delay > 0 && delay < 24 * 3600_000) {
      this.rerequestTimer = setTimeout(() => this.request(), delay);
    }
  }

  private publish(prevSub: string | null): void {
    const next: HostAuthSnapshot = {
      status: !this.heardFromHost ? 'loading' : this.token ? 'signed_in' : 'signed_out',
      email: this.email,
      sub: this.sub,
    };
    const changed =
      next.status !== this.snapshot.status ||
      next.email !== this.snapshot.email ||
      next.sub !== this.snapshot.sub ||
      prevSub !== this.sub;
    this.snapshot = next;
    if (changed) for (const l of this.listeners) l();
  }

  private request(): void {
    try {
      window.parent.postMessage({ type: 'sas-arranger:token-request' }, '*');
    } catch {
      // parent gone — nothing to do
    }
  }

  /** Fresh-enough cached token, or ask the host and wait briefly. */
  async getToken(): Promise<string | null> {
    if (this.token && Date.now() < this.expMs - STALE_MARGIN_MS) return this.token;
    return new Promise<string | null>((resolve) => {
      this.pendingWaiters.push(resolve);
      this.request();
      setTimeout(() => {
        const idx = this.pendingWaiters.indexOf(resolve);
        if (idx >= 0) {
          this.pendingWaiters.splice(idx, 1);
          resolve(this.token);
        }
      }, REQUEST_TIMEOUT_MS);
    });
  }

  /** The gateway rejected the token — drop it and re-request. */
  invalidate(): void {
    this.token = null;
    this.expMs = 0;
    this.request();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): HostAuthSnapshot => this.snapshot;
}

function computeEmbedded(): boolean {
  try {
    return (
      new URLSearchParams(window.location.search).get('embed') === 'host' &&
      window.parent !== window
    );
  } catch {
    return false;
  }
}

export const IS_EMBEDDED: boolean = computeEmbedded();

export const hostBridge: HostTokenBridge = new HostTokenBridge();
if (IS_EMBEDDED) hostBridge.start();

/**
 * Host-driven refresh: the desktop app posts 'sas-arranger:refresh' when a
 * Freeze & Push seals, so the SPA can invalidate its query caches instead of
 * showing a stale project list until the next natural refetch. Same trust
 * posture as the token path: only messages from our own parent are accepted.
 */
type HostRefreshListener = () => void;
const refreshListeners = new Set<HostRefreshListener>();

export function onHostRefresh(listener: HostRefreshListener): () => void {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
}

if (IS_EMBEDDED) {
  window.addEventListener('message', (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    const data = event.data as { type?: unknown } | null;
    if (!data || data.type !== 'sas-arranger:refresh') return;
    for (const listener of refreshListeners) listener();
  });
}

/**
 * Host-bound-project context: the desktop app posts
 * 'sas-arranger:project-context' whenever a project is bound (and in reply
 * to every token-request), so the embed can land on and follow the app's
 * current project. Module-level store: a context that arrives before
 * sign-in resolves is retained until the follower mounts. Same trust
 * posture as everything above — only our own parent is accepted; the store
 * itself validates the payload shape (lib/hostProject.ts).
 */
export const hostProjectStore: HostProjectStore = createHostProjectStore();

if (IS_EMBEDDED) {
  window.addEventListener('message', (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    hostProjectStore.accept(event.data);
  });
}

/**
 * Host sync state: the desktop app posts 'sas-arranger:sync-state'
 * {phase, message} whenever its SYNC button changes phase (armed / running /
 * blocked / failed / idle) and in reply to every token-request. The
 * freshness banner reads it so its copy agrees with the button two inches
 * above it — "press SYNC above" when idle, the host's own progress text
 * while a push renders. Never-heard = null, and the banner falls back to
 * the plain embedded copy, so an older host is harmless.
 */
export const hostSyncStore: HostSyncStore = createHostSyncStore();

if (IS_EMBEDDED) {
  window.addEventListener('message', (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    hostSyncStore.accept(event.data);
  });
}

/**
 * Tell the host app which mix is selected (drives its "→ ABLETON" export
 * button). Non-sensitive, so '*' targeting is fine — same rationale as
 * token-request; the host validates event.source before trusting it.
 */
export function notifyDraftSelected(draftId: string): void {
  if (!IS_EMBEDDED) return;
  try {
    window.parent.postMessage({ type: 'sas-arranger:draft-selected', draftId }, '*');
  } catch {
    // parent gone — nothing to do
  }
}

/**
 * Ask the host app to create a transition scene bridging a seam's two
 * source scenes in the composer (LOOP-A). The scene ids come from the
 * draft's own contract blocks; non-sensitive, so '*' targeting is fine —
 * the host validates event.source and runs its own scene resolution.
 */
export function notifyComposeTransition(req: {
  fromSceneId: string;
  toSceneId: string;
  seamLabel: string;
}): void {
  if (!IS_EMBEDDED) return;
  try {
    window.parent.postMessage({ type: 'sas-arranger:compose-transition', ...req }, '*');
  } catch {
    // parent gone — nothing to do
  }
}
