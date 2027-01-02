import { useLayoutEffect } from 'react';

/** The page closes its windows on Escape before anything in them hears it. Not when a field (renaming a song), or a question above the window, has its own use for the key. */
export const ownsEscape = (target: EventTarget | null): boolean =>
  (target instanceof Element && target.closest('[data-own-escape]') !== null) || document.querySelector('[role="dialog"][data-own-escape]') !== null;

/**
 * Closes a modal when Escape is pressed or the global `closeModals` event fires,
 * unless `disabled` is true (e.g. while an export, publish, or commit is actively running).
 * It listens from the moment the modal is seen: an effect after the paint misses a key that is pressed at once.
 */
export function useModalEscape(open: boolean, onClose: () => void, disabled = false): void {
  useLayoutEffect(() => {
    if (!open || disabled) return undefined;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' || e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onGlobalClose = (): void => {
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('closeModals', onGlobalClose);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('closeModals', onGlobalClose);
    };
  }, [open, onClose, disabled]);
}
