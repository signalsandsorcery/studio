/**
 * How focus last arrived (S-419 follow-up): by keyboard (Tab, arrows, a shortcut that moved it) or by pointer (a
 * click). The Space transport key yields to a focused button / scene card / tab only when it was KEYBOARD-focused —
 * Chromium's `:focus-visible` rule — so a card the user just clicked does not swallow Space. Tracked here rather than
 * read from `:focus-visible` so the rule is the same in every engine (jsdom matches `:focus-visible` like `:focus`).
 */
type Modality = 'keyboard' | 'pointer';

export class FocusModalityTracker {
  /** Before any interaction, focus counts as keyboard (an element focused at start keeps its native keys). */
  private modality: Modality = 'keyboard';
  private keyboardFocused = new WeakSet<EventTarget>();

  /** The element got focus from the keyboard (it would match `:focus-visible`). */
  isKeyboardFocused(el: EventTarget | null): boolean {
    return el !== null && this.keyboardFocused.has(el);
  }

  /** Install on a window (capture phase). Returns the uninstall. */
  install(target: Window = window): () => void {
    const onKey = (e: KeyboardEvent): void => {
      // Modifier presses alone do not move focus by keyboard.
      if (e.key === 'Meta' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Shift') return;
      this.modality = 'keyboard';
    };
    const onPointer = (): void => {
      this.modality = 'pointer';
    };
    const onFocus = (e: FocusEvent): void => {
      if (!e.target) return;
      if (this.modality === 'keyboard') this.keyboardFocused.add(e.target);
      else this.keyboardFocused.delete(e.target);
    };
    target.addEventListener('keydown', onKey, true);
    target.addEventListener('pointerdown', onPointer, true);
    target.addEventListener('mousedown', onPointer, true);
    target.addEventListener('focusin', onFocus, true);
    return (): void => {
      target.removeEventListener('keydown', onKey, true);
      target.removeEventListener('pointerdown', onPointer, true);
      target.removeEventListener('mousedown', onPointer, true);
      target.removeEventListener('focusin', onFocus, true);
    };
  }
}

let shared: FocusModalityTracker | null = null;
/** The renderer's one tracker. */
export function focusModality(): FocusModalityTracker {
  if (!shared) shared = new FocusModalityTracker();
  return shared;
}
