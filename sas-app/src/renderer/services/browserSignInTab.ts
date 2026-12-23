// Web Studio's last-resort sign-in: the gateway's sign-in page in a new tab.
// Used only when Clerk's in-page dialog could not be set up in this tab
// (its config or script did not load).
import type { ToastOptions } from '../types/toast';

export const SIGN_IN_OFFLINE = 'You are offline, so sign-in cannot start. Reconnect, then try again.';
export const SIGN_IN_NOT_OPENED = 'Sign-in could not be opened. Reload the page and try again.';

// Shown every time, because the page cannot tell whether the tab opened.
export const SIGN_IN_TAB_TOAST: ToastOptions = {
  type: 'info',
  title: 'Sign-in opens in a new tab',
  message:
    'If no tab appeared, allow pop-ups for this site and click Sign in again. After you sign in there, come back to this tab.',
  duration: 15000,
};

export type SignInTabResult =
  | { success: false; pending: true; code: 'AUTH_PENDING' }
  | { success: false; error: string };

/** The parts of `window` this uses, so a test can stand in for them. */
export interface SignInTabHost {
  location: { href: string };
  navigator: { onLine: boolean };
  open: (url: string, target: string, features: string) => unknown;
  showToast?: (options: ToastOptions) => unknown;
}

export function signInTabUrl(gatewayBase: string, returnTo: string): string {
  return `${gatewayBase}/sign-in?redirect_url=${encodeURIComponent(returnTo)}`;
}

/** Puts the sign-in address on the clipboard, for a browser in which the dialog or the tab never came. */
export async function copySignInLink(
  gatewayBase: string,
  host: { location: { href: string }; navigator: { clipboard?: { writeText(text: string): Promise<void> } } } = window,
): Promise<{ success: boolean; error?: string }> {
  try {
    // A page that is not served over HTTPS has no clipboard, and a browser may refuse the write.
    if (!host.navigator.clipboard) return { success: false, error: 'This browser does not let the page copy.' };
    // The whole address: it is pasted into another tab or browser.
    const link = new URL(signInTabUrl(gatewayBase, host.location.href), host.location.href).href;
    await host.navigator.clipboard.writeText(link);
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function openSignInTab(
  gatewayBase: string,
  host: SignInTabHost = window as unknown as SignInTabHost,
): SignInTabResult {
  // Only `false` is trustworthy: a browser that says it is online may still have no route.
  if (host.navigator.onLine === false) {
    return { success: false, error: SIGN_IN_OFFLINE };
  }
  try {
    // With "noopener", window.open returns null whether or not a tab opened
    // (HTML Standard, "window open steps"). The value says nothing about a
    // pop-up blocker, so it is not read.
    host.open(signInTabUrl(gatewayBase, host.location.href), '_blank', 'noopener,noreferrer');
  } catch {
    return { success: false, error: SIGN_IN_NOT_OPENED };
  }
  if (typeof host.showToast === 'function') host.showToast(SIGN_IN_TAB_TOAST);
  return { success: false, pending: true, code: 'AUTH_PENDING' };
}
