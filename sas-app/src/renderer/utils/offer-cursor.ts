import { ARRANGEMENT_PANE, isTextField } from '../services/edit-command-router';

/** What a person does to the page: whoever does it has the last word on where the page stands. */
const HANDS = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;

/**
 * Brings a field into sight and puts the cursor into it. Another smooth scroll may still be under way (the panel that
 * opens, the scene that is chosen) and carry it off again: when nothing moves any more it is brought into sight once more.
 */
export function showField(input: HTMLElement): void {
  input.scrollIntoView?.({ block: 'nearest' });
  input.focus({ preventScroll: true });
  let top = NaN, still = 0, looks = 0;
  const look = (): void => {
    const now = input.getBoundingClientRect().top;
    still = now === top ? still + 1 : 0;
    top = now;
    if (still < 2 && ++looks < 20) return void (next = setTimeout(look, 100));
    end();
    if (document.activeElement === input) input.scrollIntoView?.({ block: 'nearest' });
  };
  const end = (): void => {
    clearTimeout(next);
    for (const hand of HANDS) window.removeEventListener(hand, end, true);
  };
  let next = setTimeout(look, 100);
  for (const hand of HANDS) window.addEventListener(hand, end, { capture: true, passive: true });
}

/**
 * Puts the cursor into a field without being asked, a little later (the field is still opening). Not when the musician
 * has gone elsewhere since, writes in another field or works in the Arranger: the next key would land in this field.
 * Where a finger is all there is, the cursor would open the keyboard over half the page, with Play and Transitions under
 * it: there the field is only brought into sight.
 */
export function offerCursor(field: () => HTMLElement | null, afterMs: number): void {
  const before = document.activeElement;
  setTimeout(() => {
    const now = document.activeElement;
    const nobody = !now || now === document.body;
    if (!nobody && (now !== before || isTextField(now) || now.closest(ARRANGEMENT_PANE))) return;
    const input = field();
    if (!input) return;
    if (window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) input.scrollIntoView?.({ block: 'nearest' });
    else showField(input);
  }, afterMs);
}
