/**
 * Browser toast bridge for Web Lab: listens for `sas:plugin-toast` CustomEvents
 * dispatched by `BrowserPluginStateStore.showToast` and forwards them to
 * registered listeners (plus an optional accessible DOM toast banner).
 */

export type BrowserToastType = 'info' | 'success' | 'warning' | 'error';

export interface BrowserToastPayload {
  pluginId: string;
  type: BrowserToastType;
  title: string;
  message: string;
  ts: string;
}

export type BrowserToastListener = (toast: BrowserToastPayload) => void;

const listeners = new Set<BrowserToastListener>();

function normalizeToastType(raw: unknown): BrowserToastType {
  if (raw === 'success' || raw === 'warning' || raw === 'error' || raw === 'info') {
    return raw;
  }
  return 'info';
}

export function normalizePluginToastDetail(detail: unknown): BrowserToastPayload {
  const obj = detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : {};
  const title = typeof obj.title === 'string' ? obj.title : '';
  const message = typeof obj.message === 'string' ? obj.message : title;
  return {
    pluginId: typeof obj.pluginId === 'string' ? obj.pluginId : 'unknown',
    type: normalizeToastType(obj.type),
    title: title || message,
    message: message || title,
    ts: new Date().toISOString(),
  };
}

export function subscribeBrowserToasts(listener: BrowserToastListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** What was said while the page was still starting, before anything could show it. Null once something does. */
let early: BrowserToastPayload[] | null = [];
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('sas:plugin-toast', (ev: Event) => { early?.push(normalizePluginToastDetail((ev as CustomEvent).detail)); });
}

export function installBrowserToastBridge(
  onToast?: BrowserToastListener,
  target?: EventTarget | null,
): () => void {
  const eventTarget =
    target !== undefined ? target : typeof window !== 'undefined' ? window : null;
  if (!eventTarget || typeof eventTarget.addEventListener !== 'function') {
    return () => {};
  }

  const handler = (ev: Event): void => {
    const detail = (ev as CustomEvent).detail;
    const payload = normalizePluginToastDetail(detail);
    if (onToast) {
      try {
        onToast(payload);
      } catch {
        // Never break other listeners on callback error
      }
    }
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch {
        // Isolate subscriber errors
      }
    }
  };

  eventTarget.addEventListener('sas:plugin-toast', handler);
  if (onToast && eventTarget === window && early) {
    const waiting = early;
    early = null;
    for (const payload of waiting) onToast(payload);
  }
  return () => {
    eventTarget.removeEventListener('sas:plugin-toast', handler);
  };
}
