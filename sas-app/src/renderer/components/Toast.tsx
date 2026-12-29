/**
 * Toast notification component with retro-futuristic terminal aesthetic
 */
import React, { useEffect, useState } from 'react';
import { Toast as ToastType } from '../types/toast';

interface ToastProps {
  toast: ToastType;
  onClose: (id: string) => void;
}

const TOAST_ICONS: Record<ToastType['type'], string> = {
  success: '✦',
  error: '!',
  warning: '◆',
  info: '✧'
};

const TOAST_COLORS: Record<ToastType['type'], { bg: string; border: string; icon: string; accent: string }> = {
  success: {
    bg: 'bg-sas-panel/95',
    border: 'border-sas-accent/60',
    icon: 'text-sas-accent',
    accent: 'bg-sas-accent'
  },
  error: {
    bg: 'bg-sas-panel/95',
    border: 'border-sas-danger/70',
    icon: 'text-sas-danger',
    accent: 'bg-sas-danger'
  },
  warning: {
    bg: 'bg-sas-panel/95',
    border: 'border-sas-brass/70',
    icon: 'text-sas-brass',
    accent: 'bg-sas-brass'
  },
  info: {
    bg: 'bg-sas-panel/95',
    border: 'border-sas-border',
    icon: 'text-sas-brass',
    accent: 'bg-sas-brass'
  }
};

export function Toast({ toast, onClose }: ToastProps): JSX.Element {
  const [isExiting, setIsExiting] = useState(false);
  const [progress, setProgress] = useState(100);

  useEffect(() => {
    // Auto-dismiss after duration (if set and not 0)
    const duration = toast.duration ?? 5000; // Default to 5 seconds
    if (duration > 0) {
      const startTime = Date.now();
      const endTime = startTime + duration;

      // Update progress bar
      const progressInterval = setInterval(() => {
        const now = Date.now();
        const remaining = Math.max(0, endTime - now);
        const newProgress = (remaining / duration) * 100;
        setProgress(newProgress);

        if (remaining <= 0) {
          clearInterval(progressInterval);
        }
      }, 16); // ~60fps

      // Start exit animation before actual removal
      const exitTimer = setTimeout(() => {
        setIsExiting(true);
      }, duration - 300);

      // Remove toast
      const removeTimer = setTimeout(() => {
        onClose(toast.id);
      }, duration);

      return () => {
        clearInterval(progressInterval);
        clearTimeout(exitTimer);
        clearTimeout(removeTimer);
      };
    }
  }, [toast.id, toast.duration, onClose]);

  const colors = TOAST_COLORS[toast.type];

  const handleClose = (): void => {
    setIsExiting(true);
    setTimeout(() => {
      onClose(toast.id);
    }, 300);
  };

  return (
    <div
      className={`
        ${colors.bg} ${colors.border} border rounded-sm shadow-2xl
        p-2 mb-1 sm:p-4 sm:mb-3 min-w-0 sm:min-w-[320px] max-w-md backdrop-blur-sm
        transform transition-all duration-300 ease-out font-mono
        ${isExiting ? 'translate-x-full opacity-0' : 'translate-x-0 opacity-100'}
      `}
    >
      <div className="flex items-start gap-3">
        {/* Terminal-style icon */}
        <div className={`${colors.icon} text-sm font-bold flex-shrink-0 font-mono`}>
          {TOAST_ICONS[toast.type]}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0" role={toast.type === 'error' ? 'alert' : 'status'}>
          <h4 className="text-sas-text font-semibold text-xs sm:mb-1 uppercase tracking-wider">
            {toast.title}
          </h4>
          {toast.message && (
            <p className="text-sas-muted text-xs leading-relaxed whitespace-pre-wrap">
              {toast.message}
            </p>
          )}
          {(toast.action || toast.secondaryAction) && (
            <div className="mt-2 flex gap-4">
              {toast.action && (
                <button
                  onClick={toast.action.onClick}
                  className="pointer-events-auto text-xs font-medium text-sas-accent hover:text-sas-accent-hover transition-colors uppercase tracking-wide"
                >
                  {toast.action.label}
                </button>
              )}
              {toast.secondaryAction && (
                <button
                  onClick={toast.secondaryAction.onClick}
                  data-testid="toast-secondary-action"
                  className="pointer-events-auto text-xs font-medium text-sas-muted hover:text-sas-text transition-colors uppercase tracking-wide"
                >
                  {toast.secondaryAction.label}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Close button */}
        <button
          onClick={handleClose}
          aria-label="Close"
          className="pointer-events-auto flex-shrink-0 text-sas-muted hover:text-sas-text transition-colors"
        >
          <svg
            className="w-4 h-4"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      {/* Progress bar */}
      {toast.duration !== undefined && toast.duration > 0 && (
        <div className="mt-1 sm:mt-3 h-0.5 bg-sas-border rounded-full overflow-hidden">
          <div
            className={`h-full w-full origin-left ${colors.accent} transition-transform duration-100 ease-linear`}
            style={{ transform: `scaleX(${Math.max(0, Math.min(100, progress)) / 100})` }}
          />
        </div>
      )}
    </div>
  );
}
