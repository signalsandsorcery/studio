/**
 * Toast context for global toast notification management
 */
import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react';
import { plainError } from '../../shared/plain-error';
import { Toast, ToastOptions } from '../types/toast';

interface ToastContextType {
  toasts: Toast[];
  showToast: (options: ToastOptions) => string;
  hideToast: (id: string) => void;
  /** S-555: change a shown toast in place (its id, timer and position stay); a no-op once it is gone */
  updateToast: (id: string, patch: Partial<Omit<Toast, 'id'>>) => void;
  clearAllToasts: () => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

let toastIdCounter = 0;

interface ToastProviderProps {
  children: React.ReactNode;
}

export function ToastProvider({ children }: ToastProviderProps): JSX.Element {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // S-555 r3: each toast's onDismiss, by id (called once, when it is taken away)
  const dismissRef = useRef<Map<string, () => void>>(new Map());

  const showToast = useCallback((options: ToastOptions): string => {
    const id = `toast-${++toastIdCounter}`;
    // Whatever failed says it in a musician's words; the log keeps the original.
    const failed = (options.type === 'error' || options.type === 'warning') && options.message !== undefined;
    const words = failed ? plainError(options.message) : options.message;
    if (words !== options.message) console.warn(`[Toast] ${options.title}: ${options.message}`);
    const toast: Toast = {
      id,
      type: options.type || 'info',
      title: options.title,
      message: words,
      duration: options.duration !== undefined ? options.duration : 5000, // Default 5s
      action: options.action,
      ...(options.secondaryAction ? { secondaryAction: options.secondaryAction } : {})
    };

    if (options.onDismiss) dismissRef.current.set(id, options.onDismiss);
    setToasts((prev) => [...prev, toast]);
    return id;
  }, []);

  const hideToast = useCallback((id: string): void => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
    const onDismiss = dismissRef.current.get(id);
    if (onDismiss) {
      dismissRef.current.delete(id);
      try {
        onDismiss();
      } catch {
        // a dismiss callback never breaks the toast list
      }
    }
  }, []);

  const updateToast = useCallback((id: string, patch: Partial<Omit<Toast, 'id'>>): void => {
    setToasts((prev) => prev.map((toast) => (toast.id === id ? { ...toast, ...patch, id } : toast)));
  }, []);

  const clearAllToasts = useCallback((): void => {
    setToasts([]);
    const callbacks = [...dismissRef.current.values()];
    dismissRef.current.clear();
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        // as above
      }
    }
  }, []);

  // Listen for IPC toast events from main process
  useEffect(() => {
    if (window.electronAPI?.toast?.onShow) {
      // #613 (F2): main's keyed toasts: a later toast with the same key replaces the one shown
      const byKey = new Map<string, string>();
      const cleanup = window.electronAPI.toast.onShow((options: { type?: string; title: string; message?: string; duration?: number; action?: { label: string; id: string; path?: string }; key?: string }) => {
        const { action, key, ...rest } = options;
        if (key) {
          const was = byKey.get(key);
          if (was) hideToast(was);
        }
        // #613: main names a toast's button (it cannot send a function); map the id to its call here.
        const calls: Record<string, () => void> = {
          'surge-rescan': () => { void window.electronAPI?.setup?.rescanSurgeXt?.(); },
          'engine-restart': () => {
            void window.electronAPI?.setup?.restartAudioEngine?.().then((done) => {
              if (done?.status !== 'running') showToast({ type: 'error', title: 'The audio engine did not start', message: plainError(done?.error, 'Quit Studio and open it again.'), duration: 0 });
            });
          },
          'use-system-output': () => {
            const failed = (why: unknown): string => showToast({ type: 'error', title: 'The sound is not back', message: plainError(why, 'Pick an output in Settings → Audio.'), duration: 0 });
            void window.electronAPI?.audioRouting?.useSystemDefault().then((done) => { if (!done.success) failed(done.error); }, failed);
          },
          'save-as': () => { window.dispatchEvent(new CustomEvent('project:save-as-shortcut')); },
          'show-folder': () => {
            void window.electronAPI?.appPaths?.reveal(action?.path ?? '').then((shown) => {
              if (!shown.success) showToast({ type: 'warning', title: 'The folder was not shown', message: `${plainError(shown.error)} It is ${action?.path}`, duration: 0 });
            });
          },
        };
        const onClick = action ? calls[action.id] : undefined;
        const shown = showToast({
          ...rest,
          type: (options.type as ToastOptions['type']) || 'info',
          ...(action && onClick ? { action: { label: action.label, onClick } } : {}),
        });
        if (key) byKey.set(key, shown);
      });

      return cleanup;
    }
  }, [showToast, hideToast]);

  // Expose toast API globally so it can be called from anywhere
  useEffect(() => {
    (window as any).showToast = showToast;
    (window as any).hideToast = hideToast;
    (window as any).clearAllToasts = clearAllToasts;

    // Helper functions for common toast types
    (window as any).toast = {
      success: (title: string, message?: string, duration?: number) =>
        showToast({ type: 'success', title, message, duration }),
      error: (title: string, message?: string, duration?: number) =>
        showToast({ type: 'error', title, message, duration }),
      warning: (title: string, message?: string, duration?: number) =>
        showToast({ type: 'warning', title, message, duration }),
      info: (title: string, message?: string, duration?: number) =>
        showToast({ type: 'info', title, message, duration })
    };

    return () => {
      delete (window as any).showToast;
      delete (window as any).hideToast;
      delete (window as any).clearAllToasts;
      delete (window as any).toast;
    };
  }, [showToast, hideToast, clearAllToasts]);

  const value: ToastContextType = {
    toasts,
    showToast,
    hideToast,
    updateToast,
    clearAllToasts
  };

  return (
    <ToastContext.Provider value={value}>
      {children}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextType {
  const context = useContext(ToastContext);
  if (context === undefined) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}

// Global type declarations for window.toast
declare global {
  interface Window {
    showToast: (options: ToastOptions) => string;
    hideToast: (id: string) => void;
    clearAllToasts: () => void;
    toast: {
      success: (title: string, message?: string, duration?: number) => string;
      error: (title: string, message?: string, duration?: number) => string;
      warning: (title: string, message?: string, duration?: number) => string;
      info: (title: string, message?: string, duration?: number) => string;
    };
  }
}
