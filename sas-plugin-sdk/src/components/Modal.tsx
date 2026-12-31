/**
 * Modal — the SDK's one modal-stacking primitive (portal + z-tier + backdrop).
 *
 * Every SDK modal renders INSIDE a plugin's accordion section, whose animated
 * `overflow-hidden` + `transition-all` wrapper establishes a stacking context.
 * An inline `position: fixed` overlay is therefore scoped to that section and
 * can be painted UNDER a neighbouring panel (the "import modal invisible on a
 * later open" bug). This component solves that once: it portals the overlay to
 * <body> — out of every panel's stacking context — at a z-tier above all the
 * app's `z-50` dropdowns/banners but below the toast tier (`z-[9999]`), so
 * toasts still float over modals.
 *
 * Controlled: the caller owns `open` and `onClose`. The caller renders its own
 * dialog box as `children` (keep the box's `onClick={e => e.stopPropagation()}`
 * so inside-clicks don't dismiss). Escape and a backdrop click both close.
 *
 * Keyboard: Tab stays inside while it is open, and the focus goes back to where
 * it was when it closes.
 *
 * @since SDK 2.21.0
 */

import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export interface ModalProps {
  /** Controls visibility (the caller owns open/closed). */
  open: boolean;
  /** Close handler — fired on Escape and backdrop click. */
  onClose: () => void;
  /** The dialog box. Give it `onClick={e => e.stopPropagation()}`. */
  children: React.ReactNode;
  /** data-testid prefix; the backdrop is `${testIdPrefix}-overlay`. */
  testIdPrefix?: string;
  /** Close when the backdrop is clicked (default true). */
  closeOnBackdrop?: boolean;
  /** Close on Escape (default true). */
  closeOnEscape?: boolean;
  /** Focused when the modal opens (e.g. a Cancel button) so a reflexive Enter is safe. */
  initialFocusRef?: React.RefObject<HTMLElement>;
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function Modal({
  open,
  onClose,
  children,
  testIdPrefix = 'modal',
  closeOnBackdrop = true,
  closeOnEscape = true,
  initialFocusRef,
}: ModalProps): React.ReactElement | null {
  const overlayRef = useRef<HTMLDivElement>(null);
  // Read while rendering: an autofocused field in the dialog has the focus before any effect runs.
  const wasOpen = useRef(false);
  const cameFrom = useRef<Element | null>(null);
  if (open && !wasOpen.current && typeof document !== 'undefined') cameFrom.current = document.activeElement;
  wasOpen.current = open;

  // Once per opening: a caller's new handler must not pull the focus back from the button the user went to.
  useEffect(() => {
    if (!open) return undefined;
    initialFocusRef?.current?.focus();
    return () => {
      const back = cameFrom.current;
      const free = !document.activeElement || document.activeElement === document.body;
      if (free && back instanceof HTMLElement && back.isConnected) back.focus();
    };
  }, [open, initialFocusRef]);

  // Escape closes; Tab goes round inside. Also honor the app's global `closeModals`
  // custom event dispatched when global keyboard shortcuts intercept Escape.
  useEffect(() => {
    if (!open) return undefined;
    let closedThisTurn = false;
    const closeOnce = (): void => {
      if (closedThisTurn) return;
      closedThisTurn = true;
      onClose();
      queueMicrotask(() => {
        closedThisTurn = false;
      });
    };
    const onKey = (e: KeyboardEvent): void => {
      // An input method's own Escape drops a word. Safari says so by the key code alone.
      if (e.isComposing || e.keyCode === 229) return;
      if (closeOnEscape && e.key === 'Escape') {
        e.preventDefault();
        closeOnce();
      }
      const overlay = overlayRef.current;
      if (e.key !== 'Tab' || !overlay) return;
      const stops = Array.from(overlay.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (stops.length === 0) return;
      const at = document.activeElement;
      const edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
      if (at !== edge && overlay.contains(at)) return;
      e.preventDefault();
      (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
    };
    const onCloseModals = (): void => {
      if (closeOnEscape) closeOnce();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('closeModals', onCloseModals);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('closeModals', onCloseModals);
    };
  }, [open, onClose, closeOnEscape]);

  if (!open) return null;

  return createPortal(
    <div
      ref={overlayRef}
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-sas-bg/70 sas-modal-backdrop p-4"
      data-testid={`${testIdPrefix}-overlay`}
      onClick={closeOnBackdrop ? onClose : undefined}
    >
      {children}
    </div>,
    document.body,
  );
}

export default Modal;
