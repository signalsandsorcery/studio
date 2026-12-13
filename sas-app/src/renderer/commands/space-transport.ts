/**
 * Space as the transport key (S-419, D-223): "the space bar should be play/stop in whatever context is currently
 * active, when in double space bar plays/stops the current slected scence". Pure: the key filter and the
 * single/double-press state machine; the keyboard hook feeds them and dispatches what they return on the bus.
 *
 * - One press: `ui.transport.toggle` in the active context (the arrangement row or the scene row), at once — a DAW
 *   never delays Play to wait for a possible second press.
 * - A second press within DOUBLE_SPACE_WINDOW_MS converts it to "play/stop the selected scene":
 *   - the first press STARTED the arrangement → stop it, then play the selected scene;
 *   - the first press STOPPED the arrangement → play the selected scene (the arrangement is not restarted);
 *   - the context was the scene row → swallowed (the first press already toggled the selected scene).
 *   No third-press semantics: the next press after a pair is a new first press.
 *   (D-039: starting either one stops the other in the engine; nothing here adds a second exclusivity rule.)
 */
import type { TransportContext } from './transport-context';

/** A second Space within this many ms of the first is a double press. Steve tunes it by feel. */
export const DOUBLE_SPACE_WINDOW_MS = 300;

/** Inputs that activate (toggle, press, open a picker) on Space rather than type it. */
const ACTIVATING_INPUT_TYPES: readonly string[] = ['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'color'];

/**
 * Focused elements that activate on Space themselves (buttons, tabs, scene cards, accordion headers, selects…). They
 * keep Space only when KEYBOARD-focused (`:focus-visible`); after a click Space is the transport key.
 */
export const ACTIVATES_ON_SPACE_SELECTOR = [
  'button',
  ...ACTIVATING_INPUT_TYPES.map((t: string): string => `input[type="${t}"]`),
  'a[href]',
  'summary',
  '[role="button"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="combobox"]',
  '[role="listbox"]',
].join(', ');

/** What counts as an open modal (the view state's set, plus aria-modal). */
export const SPACE_MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-testid$="-modal"]';

/** The parts of a KeyboardEvent the filter reads. */
export interface SpaceKeyEvent {
  key: string;
  repeat: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  target: EventTarget | null;
}

/**
 * - `not-space`: another key.
 * - `not-ours`: Space that types or activates natively, an open modal, a modifier chord, or a key a component
 *   already handled — left alone.
 * - `repeat`: an auto-repeat of a Space we own — swallowed (no scroll, no extra toggles).
 * - `transport`: ours.
 */
export type SpaceDisposition = 'not-space' | 'not-ours' | 'repeat' | 'transport';

function isShown(el: Element): boolean {
  const html = el as HTMLElement;
  if (html.hidden) return false;
  const view = el.ownerDocument?.defaultView;
  const style = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(html) : null;
  return !style || (style.display !== 'none' && style.visibility !== 'hidden');
}

export function isModalOpen(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(SPACE_MODAL_SELECTOR)).some(isShown);
}

/** Inputs where Space neither types nor activates (a fader just moved keeps the transport key). */
const SPACE_INERT_INPUT_TYPES: ReadonlySet<string> = new Set(['range']);

/** Space types here: text fields, textareas, selects, editable content (whatever the focus came from). */
export function typesSpace(el: Element): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return !SPACE_INERT_INPUT_TYPES.has(type) && !ACTIVATING_INPUT_TYPES.includes(type);
  }
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const html = el as HTMLElement;
  if (html.isContentEditable === true || html.contentEditable === 'true') return true;
  return typeof el.closest === 'function' && el.closest('[contenteditable=""], [contenteditable="true"]') !== null;
}

/**
 * `keyboardFocused(el)`: did focus reach `el` by keyboard (FocusModalityTracker)? Only then does an activating
 * element keep its native Space. Default: always (every activating element keeps Space).
 */
export function spaceDisposition(
  e: SpaceKeyEvent,
  doc: Document,
  keyboardFocused: (el: Element) => boolean = (): boolean => true
): SpaceDisposition {
  if (e.key !== ' ') return 'not-space';
  if (e.metaKey || e.ctrlKey || e.altKey) return 'not-ours';
  if (e.defaultPrevented) return 'not-ours';
  const target = e.target as Element | null;
  if (target && typeof target.closest === 'function') {
    if (typesSpace(target)) return 'not-ours';
    if (target.closest(ACTIVATES_ON_SPACE_SELECTOR) && keyboardFocused(target)) return 'not-ours';
  }
  if (isModalOpen(doc)) return 'not-ours';
  return e.repeat ? 'repeat' : 'transport';
}

/** What the hook knows at the moment of a press. */
export interface SpaceSnapshot {
  context: TransportContext;
  /** The arrangement is playing or has a queued Play (S-192): a press in its context stops it. */
  arrangementActive: boolean;
}

export interface TransportDispatch {
  commandId: string;
  args: Record<string, unknown>;
}

type FirstPress = { at: number; kind: 'arrangement-start' | 'arrangement-stop' | 'scene' };

const PLAY_SELECTED_SCENE: TransportDispatch = { commandId: 'ui.scene.playToggle', args: { playing: true } };
const STOP_ARRANGEMENT: TransportDispatch = { commandId: 'ui.arrangement.stop', args: {} };

export class SpaceTransportMachine {
  private first: FirstPress | null = null;

  constructor(private readonly windowMs: number = DOUBLE_SPACE_WINDOW_MS) {}

  /** A Space press at `now` (ms): the commands to dispatch, in order. */
  press(now: number, snapshot: SpaceSnapshot): TransportDispatch[] {
    const first = this.first;
    if (first && now - first.at <= this.windowMs) {
      this.first = null;
      if (first.kind === 'scene') return [];
      // Both arrangement cases end with the selected scene playing (the deck was idle while the arrangement owned
      // the output, D-039), so the conversion asks for "playing", not a blind toggle of a deck state that may not
      // have caught up yet.
      return first.kind === 'arrangement-start' ? [STOP_ARRANGEMENT, PLAY_SELECTED_SCENE] : [PLAY_SELECTED_SCENE];
    }
    const kind: FirstPress['kind'] =
      snapshot.context === 'scene' ? 'scene' : snapshot.arrangementActive ? 'arrangement-stop' : 'arrangement-start';
    this.first = { at: now, kind };
    return [{ commandId: 'ui.transport.toggle', args: { context: snapshot.context } }];
  }

  reset(): void {
    this.first = null;
  }
}
