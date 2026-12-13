/**
 * "Are you sure?" modal — dependency-free (the SPA's posture: no dialog
 * library) and used for every destructive action on the projects page.
 *
 * `window.confirm` was the placeholder; it can't carry the two-line
 * cloud-only/local-safe explanation a project delete needs, it blocks the
 * whole frame (fatal inside the desktop webview embed), and it can't show
 * the in-flight state while the purge runs.
 *
 * Behaviour: Escape and a backdrop click cancel, focus lands on Cancel (the
 * safe default), and confirming is disabled while `busy`.
 */
import { useEffect, useRef, type ReactNode } from 'react';

export interface ConfirmDialogProps {
  title: string;
  /** The explanation body — say plainly what is and isn't destroyed. */
  children: ReactNode;
  confirmLabel: string;
  /** Styles the confirm button as destructive (red). */
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): JSX.Element {
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel]);

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        // Clicks inside must not reach the backdrop's dismiss handler.
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-dialog-title">{title}</h2>
        <div className="modal-body">{children}</div>
        <div className="modal-actions">
          <button ref={cancelRef} onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            className={destructive ? 'danger' : 'primary'}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
