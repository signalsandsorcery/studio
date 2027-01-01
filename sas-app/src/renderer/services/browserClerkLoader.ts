// Dynamic Clerk JS loader for browser mode.
// Fetches same-origin GET /s/_/config.json -> { clerk: { scriptUrl, publishableKey, integrity } }
// and wires window.__SAS_CLERK_GET_TOKEN__, __SAS_CLERK_OPEN_SIGN_IN__, and __SAS_CLERK_LOGOUT__.

import { bringVisitorSongs, noteVisitorSignsIn } from './browserVisitorSongs';
import { PAGE_HOME } from './browserWorklets';

interface ClerkConfigResponse {
  clerk?: {
    scriptUrl?: string;
    publishableKey?: string;
    integrity?: string;
  };
}

interface ClerkInstance {
  user?: { id: string } | null;
  addListener?: (callback: () => void) => () => void;
  load: (options?: Record<string, unknown>) => Promise<void>;
  session?: {
    getToken: (options?: { skipCache?: boolean }) => Promise<string | null>;
  } | null;
  openSignIn: (opts?: Record<string, unknown>) => void;
  signOut: (opts?: Record<string, unknown>) => Promise<void>;
}

declare global {
  interface Window {
    Clerk?: ClerkInstance;
    /** `renew`: a token fresh from the sign-in service, not the one the page still holds. */
    __SAS_CLERK_GET_TOKEN__?: (renew?: boolean) => Promise<string | null>;
    __SAS_CLERK_OPEN_SIGN_IN__?: () => void;
    __SAS_CLERK_LOGOUT__?: () => Promise<void>;
  }
}

let loaderPromise: Promise<void> | null = null;
let account: string | null | undefined;
let leaving = false;
let visitorSongsKept = false;
export const CLERK_SESSION_READY_EVENT = 'sas:clerk-session-ready';
/** Whether Clerk resolved an authenticated user identity on this browser page. */
export const hasClerkAccount = (): boolean => Boolean(account);
/** Whether the songs from before this sign-in could not be taken along. */
export const areVisitorSongsKept = (): boolean => visitorSongsKept;
/** Whether this page was opened by somebody who is not signed in. It stays so until the page is loaded again. */
export const isVisitorPage = (): boolean => account === null;
/** Somebody asks to sign in here, in this page or in a tab that it opens. */
export function noteSignInAsked(): void {
  if (account === null) noteVisitorSignsIn();
}
const GUEST = 'guest';
const scopeKey = (scope: string, key: string): string => 'studio:v2:' + scope + ':' + key;

// A document belongs to one identity for its entire lifetime. Never relabel
// old data whose owner was not recorded, even on the first authenticated load.
export function browserStorageKey(key: string): string {
  if (account === undefined) return key;
  return scopeKey(account ? 'user:' + encodeURIComponent(account) : GUEST, key);
}

function identityChanged(clerk: ClerkInstance): boolean {
  if (leaving) return true;
  if (account === undefined || (clerk.user?.id ?? null) === account) return false;
  leaving = true;
  // Drop the React tree, undo stack, audio engine and pending project state
  // together. Never allow a token for the next user into the old document.
  document.getElementById('root')?.replaceChildren();
  window.location.reload();
  return true;
}

/**
 * Whether the page may run this script. One from another address needs https and a sum that the browser compares: without
 * it, whoever can change the file there runs code with the account of everybody who signs in. The song page and the music
 * site hold to the same rule.
 */
function mayRun(src: string, integrity?: string): boolean {
  let url: URL;
  try {
    url = new URL(src, window.location.href);
  } catch {
    return false;
  }
  if (url.origin === window.location.origin) return true;
  return url.protocol === 'https:' && typeof integrity === 'string' && /^sha(384|512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity);
}

function loadScript(src: string, publishableKey?: string, integrity?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = Array.from(document.querySelectorAll('script')).find(
      (el) => el.getAttribute('src') === src || el.src === src,
    );
    if (existing) {
      if (window.Clerk || existing.dataset.sasLoaded === 'true') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener(
        'error',
        () => {
          existing.remove();
          reject(new Error(`Failed to load Clerk script: ${src}`));
        },
        { once: true },
      );
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.crossOrigin = 'anonymous';
    if (publishableKey) {
      script.setAttribute('data-clerk-publishable-key', publishableKey);
    }
    if (integrity) {
      script.integrity = integrity;
    }
    script.onload = () => {
      script.dataset.sasLoaded = 'true';
      resolve();
    };
    script.onerror = () => {
      script.remove();
      reject(new Error(`Failed to load Clerk script: ${src}`));
    };
    document.head.appendChild(script);
  });
}

const RETURN_TO_KEY = 'sas_return_to';

function saveReturnTo(url: string): void {
  try {
    sessionStorage.setItem(RETURN_TO_KEY, url);
  } catch {
    // ignore storage errors
  }
  try {
    document.cookie = `${RETURN_TO_KEY}=${encodeURIComponent(url)}; path=/; SameSite=Lax; max-age=600`;
  } catch {
    // ignore cookie errors
  }
}

function consumeReturnTo(): string | null {
  try {
    const fromSession = sessionStorage.getItem(RETURN_TO_KEY);
    if (fromSession) {
      sessionStorage.removeItem(RETURN_TO_KEY);
      document.cookie = `${RETURN_TO_KEY}=; path=/; max-age=0`;
      return fromSession;
    }
  } catch {
    // ignore
  }
  try {
    const m = document.cookie.match(/(?:^|;\s*)sas_return_to=([^;]+)/);
    if (m) {
      document.cookie = `${RETURN_TO_KEY}=; path=/; max-age=0`;
      return decodeURIComponent(m[1]);
    }
  } catch {
    // ignore
  }
  return null;
}

export function initBrowserClerk(bootstrap = false): Promise<void> {
  if (loaderPromise) return loaderPromise;
  if (bootstrap) account = null;
  const run = (async () => {
    let initialized = false;
    if (typeof window === 'undefined' || (!bootstrap && (window as unknown as { electronAPI?: { __isBrowserShim?: boolean } }).electronAPI?.__isBrowserShim !== true)) {
      loaderPromise = null;
      return;
    }
    try {
      const res = await fetch('/s/_/config.json', { credentials: 'same-origin' });
      if (!res.ok) return;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) return;
      const cfg = (await res.json()) as ClerkConfigResponse;
      const scriptUrl = cfg?.clerk?.scriptUrl;
      const publishableKey = cfg?.clerk?.publishableKey;
      if (!scriptUrl || !publishableKey) return;
      if (!mayRun(scriptUrl, cfg?.clerk?.integrity)) {
        console.warn('[Sign-in] The sign-in script has no valid sum, so it is not loaded.');
        return;
      }

      await loadScript(scriptUrl, publishableKey, cfg?.clerk?.integrity);
      const clerk = window.Clerk;
      if (!clerk) return;
      await clerk.load({
        appearance: {
          variables: {
            colorBackground: '#0C1016',
            colorInputBackground: '#121822',
            colorInputText: '#F7FFFB',
            colorText: '#F7FFFB',
            colorTextSecondary: '#AAB8C7',
            colorPrimary: '#E0A958',
            colorTextOnPrimaryBackground: '#050608',
            colorDanger: '#FF5C7A',
            colorNeutral: '#F7FFFB',
          },
          elements: {
            cardBox: { border: '1px solid #1F2A3A' },
            footer: { background: '#121822' },
          },
        },
      });
      if (bootstrap || account === undefined) account = clerk.user?.id ?? null;
      if (bootstrap && account) visitorSongsKept = bringVisitorSongs(scopeKey(GUEST, ''), browserStorageKey('')) === 'kept';
      if (identityChanged(clerk)) return;
      const notifySessionReady = () => {
        if (!leaving && account && clerk.user?.id === account && clerk.session) {
          window.dispatchEvent(new CustomEvent(CLERK_SESSION_READY_EVENT));
        }
      };
      clerk.addListener?.(() => {
        if (!identityChanged(clerk)) notifySessionReady();
      });
      window.addEventListener('pageshow', () => {
        if (!identityChanged(clerk)) notifySessionReady();
      });
      window.addEventListener('focus', () => {
        if (!identityChanged(clerk)) notifySessionReady();
      });

      // W375: Restore hash-preserving return URL after Clerk redirect if present
      const savedReturn = consumeReturnTo();
      if (savedReturn && savedReturn.startsWith(window.location.origin) && savedReturn !== window.location.href) {
        try {
          window.history.replaceState(null, '', savedReturn);
        } catch {
          // ignore
        }
      }

      window.__SAS_CLERK_GET_TOKEN__ = async (renew = false) => {
        try {
          if (identityChanged(clerk) || account === null) return null;
          let token = await clerk.session?.getToken(renew ? { skipCache: true } : undefined);
          if (!token && account) {
            // On mobile tab wake / LTE handoff, Clerk's session object or 60s JWT refresh may lag briefly behind clerk.user.
            const delays = [150, 350, 700];
            for (const ms of delays) {
              await new Promise((r) => window.setTimeout(r, ms));
              if (identityChanged(clerk)) return null;
              token = await clerk.session?.getToken({ skipCache: true }).catch(() => null);
              if (token) break;
            }
          }
          return identityChanged(clerk) ? null : token ?? null;
        } catch {
          return null;
        }
      };
      let pendingCheck: number | undefined;
      window.__SAS_CLERK_OPEN_SIGN_IN__ = () => {
        if (identityChanged(clerk)) return;
        // If Clerk already holds an active session for this account (e.g. initial /v1/me failed transiently on mobile LTE),
        // trigger profile hydration directly rather than calling openSignIn() which bounce-redirects back to /lab.
        if (account && clerk.user?.id === account && clerk.session) {
          notifySessionReady();
          return;
        }
        // A Clerk notification can arrive before its user property is ready.
        // Observe only the SDK's in-memory identity and keep the same account
        // isolation boundary as the normal listener. Never poll for tokens.
        window.clearInterval(pendingCheck);
        const deadline = Date.now() + 5 * 60_000;
        pendingCheck = window.setInterval(() => {
          if (identityChanged(clerk) || Date.now() >= deadline) window.clearInterval(pendingCheck);
        }, 500);
        const returnUrl = window.location.href;
        saveReturnTo(returnUrl);
        // A redirect to the current hash route only changes the fragment.
        // Force a fresh document so Clerk hydrates the new session before
        // Studio reads account-scoped storage. consumeReturnTo restores it.
        const destination = new URL(PAGE_HOME, window.location.origin);
        destination.searchParams.set('studio_signin', 'complete');
        const redirect = destination.href;
        try {
          clerk.openSignIn({
            redirectUrl: redirect,
            afterSignInUrl: redirect,
            afterSignUpUrl: redirect,
            fallbackRedirectUrl: redirect,
            forceRedirectUrl: redirect,
          });
        } catch {
          window.open(`/sign-in?redirect_url=${encodeURIComponent(returnUrl)}`, '_blank', 'noopener,noreferrer');
        }
      };
      window.__SAS_CLERK_LOGOUT__ = async () => {
        try {
          await clerk.signOut();
          identityChanged(clerk);
        } catch {
          // ignore sign-out errors
        }
      };
      initialized = true;
    } catch {
      // Safe no-op when /s/_/config.json is unavailable in offline/dev preview
    } finally {
      if (!initialized) {
        loaderPromise = null;
      }
    }
  })();
  loaderPromise = run;
  return run;
}
