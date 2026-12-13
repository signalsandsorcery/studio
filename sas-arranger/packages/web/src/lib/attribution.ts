/**
 * Who made a change (S-199, the gateway's B4 attribution): every sync call
 * says it comes from the web, and from which kind of device — "iPhone",
 * "iPad", "Android" or "Browser" (never more: the label is shown to people,
 * "iPhone · 14:02", and must not fingerprint anyone). Draft views, versions
 * and proposals carry them back, so the other device can say "3 changes from
 * your iPhone". Pure, tested.
 */

export type WebDevice = 'iPhone' | 'iPad' | 'Android' | 'Browser';

export interface NavigatorLike {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
}

export function webDevice(nav: NavigatorLike | undefined = typeof navigator !== 'undefined' ? navigator : undefined): WebDevice {
  if (!nav) return 'Browser';
  const ua = nav.userAgent ?? '';
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  // iPadOS asks for the desktop site: a "Macintosh" with a touch screen is an iPad.
  if (/iPad/.test(ua) || (nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  return 'Browser';
}

/** The headers every gateway call carries (the gateway ignores, never refuses, a bad value). */
export function attributionHeaders(nav?: NavigatorLike): Record<string, string> {
  return { 'X-SAS-Client': 'web', 'X-SAS-Device': webDevice(nav) };
}

/** A draft's attribution as the gateway returns it. */
export interface Attribution {
  client_kind?: string | null;
  device_label?: string | null;
}

/** "your Mac", "your iPhone", "the desktop", "the web", "another device". */
export function whoChanged(from: Attribution | null | undefined): string {
  const label = from?.device_label?.trim();
  if (label) return `your ${label}`;
  if (from?.client_kind === 'desktop') return 'the desktop';
  if (from?.client_kind === 'web') return 'the web';
  return 'another device';
}
