/**
 * "3 changes from your Mac · Undo" (S-199): another device's batch just
 * arrived. Undo sends that batch's inverse as new ops (a field written since
 * is kept); the toast goes by itself after a while.
 */
import { useEffect } from 'react';

export const REMOTE_TOAST_MS = 10_000;

export interface RemoteToastProps {
  text: string;
  /** A new key restarts the toast's time. */
  toastKey: number;
  onUndo?: () => void;
  onDismiss: () => void;
  className?: string;
}

export function RemoteToast({ text, toastKey, onUndo, onDismiss, className }: RemoteToastProps): JSX.Element {
  useEffect(() => {
    const timer = setTimeout(onDismiss, REMOTE_TOAST_MS);
    return () => clearTimeout(timer);
    // Only a new toast restarts the time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toastKey]);
  return (
    <p className={`remote-toast ${className ?? ''}`} role="status" data-sas-part="remote-toast">
      <span>{text}</span>
      {onUndo && (
        <button type="button" className="link-button" data-sas-part="remote-undo" onClick={onUndo}>
          Undo
        </button>
      )}
      <button type="button" className="phone-icon" aria-label="Dismiss" onClick={onDismiss}>
        ✕
      </button>
    </p>
  );
}
