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
  info: 'border-sas-border bg-sas-panel text-sas-text',
  success: 'border-emerald-500/60 bg-sas-panel text-sas-text',
  warning: 'border-amber-500/60 bg-sas-panel text-sas-text',
  error: 'border-red-500/70 bg-sas-panel text-red-200',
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
        const evicted = withoutDup.slice(0, Math.max(0, withoutDup.length - 3));
        for (const item of evicted) {
          const oldTimer = timers.get(item.id);
          if (oldTimer !== undefined) {
            clearTimeout(oldTimer);
            timers.delete(item.id);
          }
        }
        return [...withoutDup.slice(-3), { ...payload, id }];
      });
      const timer = setTimeout(() => {
        timers.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, payload.type === 'error' || payload.type === 'warning' ? autoDismissMs * FAILURE_STAYS : autoDismissMs);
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
      className="fixed bottom-24 sm:bottom-4 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9999] flex flex-col gap-2 pointer-events-none"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.type === 'error' ? 'alert' : 'status'}
          aria-live={toast.type === 'error' ? 'assertive' : 'polite'}
          data-testid="browser-toast-item"
          data-toast-type={toast.type}
          className={`pointer-events-auto w-full max-w-full min-w-0 overflow-hidden rounded border px-3 py-2 shadow-lg flex items-start gap-2 ${TYPE_STYLES[toast.type]}`}
        >
          <div className="flex-1 min-w-0">
            {toast.title && (
              <div className="text-xs font-semibold truncate">{toast.title}</div>
            )}
            {toast.message && toast.message !== toast.title && (
              <div className="text-xs text-sas-muted break-words">{toast.message}</div>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => dismiss(toast.id)}
            className="shrink-0 min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-2 py-1 text-xs text-sas-muted hover:text-sas-text rounded"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
};
