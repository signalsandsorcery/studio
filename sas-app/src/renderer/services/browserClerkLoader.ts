// Dynamic Clerk JS loader for browser mode.
// Fetches same-origin GET /s/_/config.json -> { clerk: { scriptUrl, publishableKey, integrity } }
// and wires window.__SAS_CLERK_GET_TOKEN__, __SAS_CLERK_OPEN_SIGN_IN__, and __SAS_CLERK_LOGOUT__.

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
  load: () => Promise<void>;
  session?: {
    getToken: () => Promise<string | null>;
  } | null;
  openSignIn: (opts?: Record<string, unknown>) => void;
  signOut: (opts?: Record<string, unknown>) => Promise<void>;
}

declare global {
  interface Window {
    Clerk?: ClerkInstance;
    __SAS_CLERK_GET_TOKEN__?: () => Promise<string | null>;
    __SAS_CLERK_OPEN_SIGN_IN__?: () => void;
    __SAS_CLERK_LOGOUT__?: () => Promise<void>;
  }
}

let loaderPromise: Promise<void> | null = null;
let account: string | null | undefined;
let leaving = false;

// A document belongs to one identity for its entire lifetime. Never relabel
// old data whose owner was not recorded, even on the first authenticated load.
export function browserStorageKey(key: string): string {
  if (account === undefined) return key;
  const scope = account ? 'user:' + encodeURIComponent(account) : 'guest';
  return 'studio:v2:' + scope + ':' + key;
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

      await loadScript(scriptUrl, publishableKey, cfg?.clerk?.integrity);
      const clerk = window.Clerk;
      if (!clerk) return;
      await clerk.load();
      if (bootstrap) account = clerk.user?.id ?? null;
      if (identityChanged(clerk)) return;
      clerk.addListener?.(() => { identityChanged(clerk); });
      window.addEventListener('pageshow', () => { identityChanged(clerk); });

      // W375: Restore hash-preserving return URL after Clerk redirect if present
      const savedReturn = consumeReturnTo();
      if (savedReturn && savedReturn.startsWith(window.location.origin) && savedReturn !== window.location.href) {
        try {
          window.history.replaceState(null, '', savedReturn);
        } catch {
          // ignore
        }
      }

      window.__SAS_CLERK_GET_TOKEN__ = async () => {
        try {
          if (identityChanged(clerk) || account === null) return null;
          const token = await clerk.session?.getToken();
          return identityChanged(clerk) ? null : token ?? null;
        } catch {
          return null;
        }
      };
      window.__SAS_CLERK_OPEN_SIGN_IN__ = () => {
        const returnUrl = window.location.href;
        saveReturnTo(returnUrl);
        try {
          clerk.openSignIn({
            redirectUrl: returnUrl,
            afterSignInUrl: returnUrl,
            afterSignUpUrl: returnUrl,
            fallbackRedirectUrl: returnUrl,
            forceRedirectUrl: returnUrl,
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
