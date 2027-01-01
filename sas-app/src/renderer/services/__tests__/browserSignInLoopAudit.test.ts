import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

describe('Browser mode Sign-In -> redirect -> token -> Logout -> Sign-In loop', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    jest.resetModules();
    document.head.innerHTML = '';
    sessionStorage.clear();
    localStorage.clear();
    const win = window as unknown as Record<string, unknown>;
    win.electronAPI = { __isBrowserShim: true };
    delete win.Clerk;
    delete win.__SAS_CLERK_GET_TOKEN__;
    delete win.__SAS_CLERK_OPEN_SIGN_IN__;
    delete win.__SAS_CLERK_LOGOUT__;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    jest.restoreAllMocks();
  });

  it('retries after offline config failure, avoids duplicate script tags, and supports Sign-In -> Logout -> Sign-In', async () => {
    let failOffline = true;
    const scriptUrl = 'https://clerk.example.test/clerk.browser.js';
    const tokenMock = jest.fn(async () => 'jwt-token-1');
    const openSignInMock = jest.fn();
    const signOutMock = jest.fn(async () => {
      Object.assign(window.Clerk as object, { user: null, session: null });
    });

    globalThis.fetch = jest.fn(async () => {
      if (failOffline) {
        throw new Error('Network offline');
      }
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({
          clerk: { scriptUrl, publishableKey: 'pk_test_123', integrity: `sha384-${'A'.repeat(64)}` },
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const { initBrowserClerk } = await import('../browserClerkLoader');

    // 1. Offline attempt fails gracefully without throwing or wedging loaderPromise
    await initBrowserClerk();
    expect(window.__SAS_CLERK_OPEN_SIGN_IN__).toBeUndefined();
    expect(document.head.querySelectorAll('script')).toHaveLength(0);

    // 2. Network recovers -> retry succeeds, appends exactly 1 script tag
    failOffline = false;
    const initPromise = initBrowserClerk();
    await new Promise((r) => setTimeout(r, 10));
    const scripts = document.head.querySelectorAll('script');
    expect(scripts).toHaveLength(1);
    expect(scripts[0].integrity || scripts[0].getAttribute('integrity')).toBe(`sha384-${'A'.repeat(64)}`);

    window.Clerk = {
      load: jest.fn(async () => {}),
      user: null,
      session: null,
      openSignIn: openSignInMock,
      signOut: signOutMock,
    };
    scripts[0].dispatchEvent(new Event('load'));
    await initPromise;

    // Concurrent/subsequent call must not append duplicate script tags
    await initBrowserClerk();
    expect(document.head.querySelectorAll('script')).toHaveLength(1);

    // 3. Signed out: the button opens the sign-in, and there is no token
    window.__SAS_CLERK_OPEN_SIGN_IN__!();
    expect(openSignInMock).toHaveBeenCalledTimes(1);
    expect(await window.__SAS_CLERK_GET_TOKEN__!()).toBeNull();

    // 4. The redirect loads the page again, now with an account: its token is there, and no second sign-in opens
    jest.resetModules();
    const clerk = window.Clerk as unknown as Record<string, unknown>;
    Object.assign(clerk, { user: { id: 'user-1' }, session: { getToken: tokenMock } });
    await (await import('../browserClerkLoader')).initBrowserClerk();
    expect(await window.__SAS_CLERK_GET_TOKEN__!()).toBe('jwt-token-1');

    // 5. Logout: no token of that account comes out of this page any more
    jest.spyOn(console, 'error').mockImplementation(() => undefined); // jsdom cannot reload a page
    await window.__SAS_CLERK_LOGOUT__!();
    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(await window.__SAS_CLERK_GET_TOKEN__!()).toBeNull();

    // 6. The page after that signs in again
    jest.resetModules();
    await (await import('../browserClerkLoader')).initBrowserClerk();
    window.__SAS_CLERK_OPEN_SIGN_IN__!();
    expect(openSignInMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no sum', 'https://clerk.example.test/clerk.js', undefined],
    ['a sum that is none', 'https://clerk.example.test/clerk.js', 'sha1-abc'],
    ['no https', 'http://clerk.example.test/clerk.js', `sha384-${'A'.repeat(64)}`],
    ['no address', 'https://', `sha384-${'A'.repeat(64)}`],
  ])('does not load a sign-in script from elsewhere with %s', async (_, scriptUrl, integrity) => {
    jest.resetModules();
    document.head.replaceChildren();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ clerk: { scriptUrl, publishableKey: 'pk_test_123', integrity } }),
    })) as unknown as typeof fetch;
    await (await import('../browserClerkLoader')).initBrowserClerk();
    expect(document.head.querySelectorAll('script')).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no valid sum'));
  });

  it('wires the initBrowserClerk retry and the new-tab fallback in browserElectronApiShim.ts', () => {
    const shimSrc = fs.readFileSync(
      path.resolve(__dirname, '../browserElectronApiShim.ts'),
      'utf8',
    );
    const start = shimSrc.indexOf('clerkLogin: async () => {');
    const login = shimSrc.slice(start, shimSrc.indexOf('clerkCancelLogin:', start));
    expect(start).toBeGreaterThan(-1);
    expect(login).toContain('await initBrowserClerk();');
    expect(login).toContain('return openSignInTab(getGatewayBase());');
    // The fallback lives in browserSignInTab.ts. Sign-in must not open a window here and judge
    // the answer: with "noopener" window.open returns null even when the tab opened.
    expect(login).not.toContain('window.open');
    expect(login).not.toContain('popup blocked');
  });
});
