/**
 * BrowserToastHost — renders `sas:plugin-toast` events in Web Lab browser mode
 * with accessible `role="status"`, auto-dismiss, and mobile-safe positioning
 * (bottom offset above the transport bar, clamped to viewport width on 360px).
 */
import React, { useEffect, useRef, useState } from 'react';
import { plainError } from '../../shared/plain-error';
import { installBrowserToastBridge, type BrowserToastPayload } from '../services/browserToastBridge';

export interface BrowserToastHostProps {
  autoDismissMs?: number;
}

interface ActiveToast extends BrowserToastPayload {
  id: string;
}

const TYPE_STYLES: Record<BrowserToastPayload['type'], string> = {
  info: 'border-sas-border bg-sas-panel/95 text-sas-text shadow-[0_12px_32px_rgba(0,0,0,0.65)]',
  success: 'border-sas-accent/65 bg-sas-panel/95 text-sas-text shadow-[0_12px_32px_rgba(0,0,0,0.65),0_0_16px_rgba(224,169,88,0.14)]',
  warning: 'border-sas-brass/70 bg-sas-panel/95 text-sas-text shadow-[0_12px_32px_rgba(0,0,0,0.65)]',
  error: 'border-sas-danger/75 bg-sas-panel/95 text-sas-text shadow-[0_12px_32px_rgba(0,0,0,0.65)]',
};

const TYPE_GLYPH: Record<BrowserToastPayload['type'], { symbol: string; color: string }> = {
  info: { symbol: '✦', color: 'text-sas-mist' },
  success: { symbol: '✦', color: 'text-sas-jade' },
  warning: { symbol: '◆', color: 'text-sas-brass' },
  error: { symbol: '!', color: 'text-sas-danger font-bold' },
};

/** A failure takes longer to read than "Saved". */
const FAILURE_STAYS = 2;

/** Whatever failed says it in a musician's words, as on Desktop; the log keeps the original. */
function inWords(payload: BrowserToastPayload): BrowserToastPayload {
  if ((payload.type !== 'error' && payload.type !== 'warning') || !payload.message) return payload;
  const message = plainError(payload.message);
  if (message !== payload.message) console.warn(`[Toast] ${payload.title}: ${payload.message}`);
  return { ...payload, message };
}

export const BrowserToastHost: React.FC<BrowserToastHostProps> = ({ autoDismissMs = 4000 }) => {
  const [toasts, setToasts] = useState<ActiveToast[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const seqRef = useRef(1);

  const dismiss = (id: string): void => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  useEffect(() => {
    const timers = timersRef.current;
    const uninstall = installBrowserToastBridge((sent) => {
      const payload = inWords(sent);
      if (!payload.title && !payload.message) return;
      const id = `browser-toast-${seqRef.current++}`;
      setToasts((prev) => {
        // Deduplicate identical active toast (same type + title + message)
        const dup = prev.find(
          (t) =>
            t.type === payload.type &&
            t.title === payload.title &&
            t.message === payload.message,
        );
        const withoutDup = dup ? prev.filter((t) => t.id !== dup.id) : prev;
        if (dup) {
          const dupTimer = timers.get(dup.id);
          if (dupTimer !== undefined) {
            clearTimeout(dupTimer);
            timers.delete(dup.id);
          }
        }
        const isPhone = typeof window !== 'undefined' && window.innerWidth < 640;
        const maxKeep = isPhone ? 0 : 3;
        const evicted = withoutDup.slice(0, Math.max(0, withoutDup.length - maxKeep));
        for (const item of evicted) {
          const oldTimer = timers.get(item.id);
          if (oldTimer !== undefined) {
            clearTimeout(oldTimer);
            timers.delete(item.id);
          }
        }
        return [...(maxKeep > 0 ? withoutDup.slice(-maxKeep) : []), { ...payload, id }];
      });
      const isPhoneNow = typeof window !== 'undefined' && window.innerWidth < 640;
      const baseDuration = isPhoneNow ? Math.min(autoDismissMs, 1700) : autoDismissMs;
      const timer = setTimeout(() => {
        timers.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, payload.type === 'error' || payload.type === 'warning' ? baseDuration * FAILURE_STAYS : baseDuration);
      timers.set(id, timer);
    });

    return () => {
      uninstall();
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, [autoDismissMs]);

  if (toasts.length === 0) return null;

  return (
    <div
      data-testid="browser-toast-host"
      className="fixed bottom-20 sm:bottom-20 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9999] flex flex-col items-center sm:items-stretch gap-1.5 sm:gap-2 pointer-events-none"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.type === 'error' ? 'alert' : 'status'}
          aria-live={toast.type === 'error' ? 'assertive' : 'polite'}
          data-testid="browser-toast-item"
          data-toast-type={toast.type}
          className={`pointer-events-auto w-auto sm:w-full max-w-[332px] sm:max-w-full min-w-0 overflow-hidden rounded-full sm:rounded-md border backdrop-blur-md px-3.5 sm:px-3.5 py-1.5 sm:py-2.5 flex items-center sm:items-start gap-2.5 ${TYPE_STYLES[toast.type]}`}
        >
          <span aria-hidden="true" className={`shrink-0 text-xs sm:mt-0.5 leading-none ${TYPE_GLYPH[toast.type].color}`}>
            {TYPE_GLYPH[toast.type].symbol}
          </span>
          <div className="flex-1 min-w-0">
            {toast.title && (
              <div className="text-[11px] sm:text-xs font-semibold truncate">{toast.title}</div>
            )}
            {toast.message && toast.message !== toast.title && (
              <div className="text-[11px] sm:text-xs text-sas-muted truncate sm:whitespace-normal sm:break-words max-w-[240px] sm:max-w-none">{toast.message}</div>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => dismiss(toast.id)}
            className="shrink-0 min-h-[40px] min-w-[40px] -my-1.5 -mr-2.5 sm:my-0 sm:mr-0 sm:min-h-0 sm:min-w-0 px-1.5 sm:px-2 py-0.5 sm:py-1 text-xs text-sas-muted hover:text-sas-text rounded-full sm:rounded"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
};
