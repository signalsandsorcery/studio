// Pure-TS UX helper for browser capability banners (W397):
// Covers offline, 429 quota limit, and desktop-only VST3/AU/Surge actions.
// Zero raw JSON dumps, zero crashes.

export type BannerKind = 'offline' | 'quota' | 'desktop_only' | 'auth_required';

export interface CapabilityBanner {
  readonly kind: BannerKind;
  readonly title: string;
  readonly message: string;
  readonly severity: 'info' | 'warning';
  readonly dismissible: boolean;
}

export function buildCapabilityBanner(kind: BannerKind, detail?: string): CapabilityBanner {
  switch (kind) {
    case 'offline':
      return {
        kind,
        title: 'Working Offline',
        message: 'Your changes are saved locally and will sync when you reconnect.',
        severity: 'warning',
        dismissible: true,
      };
    case 'quota':
      return {
        kind,
        title: 'Daily Limit Reached',
        message: detail || 'Too many requests right now. Please wait for reset or upgrade your plan.',
        severity: 'warning',
        dismissible: true,
      };
    case 'desktop_only':
      return {
        kind,
        title: 'Desktop App Feature',
        message: detail || 'Native VST3/AU and Surge XT plugins are available in the desktop app.',
        severity: 'info',
        dismissible: true,
      };
    case 'auth_required':
      return {
        kind,
        title: 'Sign In Required',
        message: detail || 'Please sign in to sync projects and use cloud AI features.',
        severity: 'info',
        dismissible: true,
      };
  }
}
