/**
 * The phone is the web arranger's target (S-197, D-085), and the editor is
 * landscape-only (D-086): a coarse pointer on a phone-sized screen gets the
 * phone shell; held upright, it asks to be turned. Android can go fullscreen
 * and lock landscape (from a tap); iOS can't, so a one-time hint suggests
 * Add to Home Screen, which removes Safari's bars. Desktop browsers keep the
 * regular page.
 */
import { useEffect, useState } from 'react';

import type { SyncSnapshot } from './syncSession';

/** A phone: a finger, and neither side longer than a large phone's. Tablets and desktops keep the page. */
export const PHONE_QUERY = '(pointer: coarse) and (max-width: 950px) and (max-height: 950px)';
export const PORTRAIT_QUERY = '(orientation: portrait)';

function matches(query: string): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

export interface PhoneLayout {
  phone: boolean;
  portrait: boolean;
}

export function readPhoneLayout(): PhoneLayout {
  return { phone: matches(PHONE_QUERY), portrait: matches(PORTRAIT_QUERY) };
}

/** The phone / orientation, kept current as the phone turns. */
export function usePhoneLayout(): PhoneLayout {
  const [layout, setLayout] = useState(readPhoneLayout);
  useEffect(() => {
    const update = (): void => {
      const next = readPhoneLayout();
      setLayout((prev) => (prev.phone === next.phone && prev.portrait === next.portrait ? prev : next));
    };
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);
  return layout;
}

/** Fullscreen and a landscape lock, where the browser allows them (Android). Needs a tap; never throws. */
export async function enterLandscapeFullscreen(): Promise<boolean> {
  try {
    if (!document.fullscreenEnabled) return false;
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    await orientation?.lock?.('landscape');
    return true;
  } catch {
    return false;
  }
}

export const canFullscreen = (): boolean => typeof document !== 'undefined' && !!document.fullscreenEnabled;

/** iOS Safari in a tab (not already a Home Screen app): the one place the hint helps. */
export function wantsHomeScreenHint(nav: Navigator | undefined = typeof navigator !== 'undefined' ? navigator : undefined): boolean {
  if (!nav) return false;
  const ios = /iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1 && /Mobile/.test(nav.userAgent));
  const standalone = (nav as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

const HINT_KEY = 'sas-arranger:home-screen-hint';
export function hintShown(): boolean {
  try {
    return window.localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return true; // can't remember it: don't nag
  }
}
export function markHintShown(): void {
  try {
    window.localStorage.setItem(HINT_KEY, '1');
  } catch {
    // nothing to remember with
  }
}

export type SyncChipState = 'synced' | 'syncing' | 'offline' | 'attention';

/** The phone's always-visible status (D-081 point 8): Synced · Syncing… · Offline (saved, will sync) · Needs attention + the reason. */
export function syncChip(snapshot: Pick<SyncSnapshot, 'status' | 'pending' | 'error'> | null, versionMismatch = false): { state: SyncChipState; text: string } {
  if (versionMismatch) return { state: 'attention', text: 'Needs attention · reload to update' };
  if (!snapshot) return { state: 'syncing', text: 'Loading…' };
  switch (snapshot.status) {
    case 'synced':
      return { state: 'synced', text: 'Synced' };
    case 'pending':
    case 'saving':
      return { state: 'syncing', text: 'Syncing…' };
    case 'offline':
      return { state: 'offline', text: 'Offline · saved, will sync' };
    case 'retrying':
      return { state: 'attention', text: `Needs attention · ${snapshot.error ?? 'retrying'}` };
    case 'update_required':
      return { state: 'attention', text: 'Needs attention · reload to update' };
  }
}
