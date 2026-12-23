import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  openSignInTab,
  signInTabUrl,
  SIGN_IN_NOT_OPENED,
  SIGN_IN_OFFLINE,
  SIGN_IN_TAB_TOAST,
  type SignInTabHost,
} from '../browserSignInTab';

const PENDING = { success: false, pending: true, code: 'AUTH_PENDING' };
const HERE = 'https://studio.example.test/studio/?a=1&b=2#/workstation';
const THERE =
  'https://gw.example.test/sign-in?redirect_url=https%3A%2F%2Fstudio.example.test%2Fstudio%2F%3Fa%3D1%26b%3D2%23%2Fworkstation';

function hostWith(open: SignInTabHost['open'], onLine = true) {
  const showToast = jest.fn();
  const host: SignInTabHost = { location: { href: HERE }, navigator: { onLine }, open, showToast };
  return { host, showToast };
}

describe('Web sign-in in a new tab (the fallback when the in-page dialog cannot load)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete (window as unknown as { showToast?: unknown }).showToast;
  });

  it('is pending, not "popup blocked", when window.open returns null: with "noopener" it always does', () => {
    const open = jest.fn<SignInTabHost['open']>(() => null);
    const { host, showToast } = hostWith(open);

    expect(openSignInTab('https://gw.example.test', host)).toEqual(PENDING);

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(THERE, '_blank', 'noopener,noreferrer');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(SIGN_IN_TAB_TOAST);
  });

  it('answers the same whatever window.open returns, so the value is not read', () => {
    const answers = [null, undefined, {}, { closed: true }, { closed: false }].map((returned) => {
      const { host, showToast } = hostWith(jest.fn<SignInTabHost['open']>(() => returned));
      return { result: openSignInTab('https://gw.example.test', host), toasts: showToast.mock.calls.length };
    });
    for (const answer of answers) {
      expect(answer).toEqual({ result: PENDING, toasts: 1 });
    }
  });

  it('says how to recover, because the page cannot know whether the tab opened', () => {
    expect(SIGN_IN_TAB_TOAST.title).toBe('Sign-in opens in a new tab');
    expect(SIGN_IN_TAB_TOAST.message).toContain('allow pop-ups for this site');
    expect(SIGN_IN_TAB_TOAST.message).toContain('come back to this tab');
    expect(SIGN_IN_TAB_TOAST.type).toBe('info');
  });

  it('opens nothing and says so when the browser reports it is offline', () => {
    const open = jest.fn<SignInTabHost['open']>(() => null);
    const { host, showToast } = hostWith(open, false);

    expect(openSignInTab('', host)).toEqual({ success: false, error: SIGN_IN_OFFLINE });

    expect(open).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('reports a failure, with no toast, when the browser throws instead of opening', () => {
    const { host, showToast } = hostWith(
      jest.fn<SignInTabHost['open']>(() => {
        throw new Error('SyntaxError');
      }),
    );

    expect(openSignInTab('', host)).toEqual({ success: false, error: SIGN_IN_NOT_OPENED });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('still opens the tab when no toast host is mounted yet', () => {
    const open = jest.fn<SignInTabHost['open']>(() => null);
    const host: SignInTabHost = { location: { href: HERE }, navigator: { onLine: true }, open };

    expect(openSignInTab('', host)).toEqual(PENDING);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('builds the gateway address: same origin when the base is empty, the whole return address escaped', () => {
    expect(signInTabUrl('https://gw.example.test', HERE)).toBe(THERE);
    expect(signInTabUrl('', 'http://localhost/studio/#/workstation')).toBe(
      '/sign-in?redirect_url=http%3A%2F%2Flocalhost%2Fstudio%2F%23%2Fworkstation',
    );
  });

  it('uses the real window by default and calls open as its method', () => {
    const open = jest.spyOn(window, 'open').mockImplementation(function (this: unknown) {
      // A detached call (`const open = window.open; open(...)`) throws "Illegal invocation" in a browser.
      if (this !== window) throw new TypeError('Illegal invocation');
      return null;
    });
    const showToast = jest.fn();
    (window as unknown as { showToast?: unknown }).showToast = showToast;

    expect(openSignInTab('')).toEqual(PENDING);

    expect(open).toHaveBeenCalledWith(
      `/sign-in?redirect_url=${encodeURIComponent(window.location.href)}`,
      '_blank',
      'noopener,noreferrer',
    );
    expect(showToast).toHaveBeenCalledWith(SIGN_IN_TAB_TOAST);
  });
});
