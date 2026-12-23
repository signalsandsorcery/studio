import { ARRANGEMENT_PANE, isTextField } from '../services/edit-command-router';

/**
 * Puts the cursor into a field without being asked, a little later (the field is still opening). Not when the musician
 * has gone elsewhere since, writes in another field or works in the Arranger: the next key would land in this field.
 */
export function offerCursor(field: () => HTMLElement | null, afterMs: number): void {
  const before = document.activeElement;
  setTimeout(() => {
    const now = document.activeElement;
    const nobody = !now || now === document.body;
    if (!nobody && (now !== before || isTextField(now) || now.closest(ARRANGEMENT_PANE))) return;
    const input = field();
    input?.scrollIntoView?.({ block: 'nearest' });
    input?.focus({ preventScroll: true });
  }, afterMs);
}
