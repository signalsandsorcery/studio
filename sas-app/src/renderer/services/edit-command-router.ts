/**
 * The Edit menu's router (S-099, D-048). The main process's Edit menu
 * (app-menu.ts) sends its commands here, from a mouse click or from its
 * accelerator:
 *  - focus in the arrangement editor's pane (not in a text field there): the
 *    editor runs it — the matching key goes to the editor root, so the menu
 *    and the keyboard share ONE implementation (the editor's own ⌘C / ⌘X /
 *    ⌘V / ⌥⌘V / ⌘D / Delete / ⌘A; ⌘Z / ⇧⌘Z reach the pane's arrangement undo);
 *  - Undo and Redo anywhere else but in a text field: the song's, as with
 *    the same keys;
 *  - anything else: the standard editing command (main's `app:edit-native`),
 *    exactly what the menu's roles did before. Paste Linked and Duplicate
 *    have none.
 *
 * A key the page already handled (its keydown prevented) and the menu then
 * delivers too (a platform that fires accelerators for handled keys) runs
 * once: a menu command within DEDUPE_MS of a handled keydown for it is dropped.
 *
 * S-390: installed, the menu's commands are `ui.edit.<command>` on the command bus (one path for every gesture
 * source) and the dedupe is the bus's: a handled keydown is `markHandled`, the menu's command asks
 * `wasJustHandled`. The class keeps its own window for direct use (and its tests).
 */
import { commandBus, setEditRoute } from '../commands';
import type { EditMenuCommand } from '../commands/local-commands';

export type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'pasteLinked' | 'duplicate' | 'delete' | 'split' | 'join' | 'selectAll';

export type EditRoute = 'arrangement' | 'song' | 'native' | 'ignored';

/** A handled keydown this close to the menu's command means the page already ran it. */
export const DEDUPE_MS = 250;

export const ARRANGEMENT_PANE = '[data-own-shortcuts="arrangement"]';
const ARRANGEMENT_EDITOR = '[data-sas-part="arranger"]';
/** A view of the pane without the editor, with an Undo of its own (the song's words). */
const OWN_UNDO = '[data-own-undo]';

interface KeySpec {
  key: string;
  mod: boolean;
  shift?: boolean;
  alt?: boolean;
}

const KEYS: Record<EditCommand, KeySpec> = {
  undo: { key: 'z', mod: true },
  redo: { key: 'z', mod: true, shift: true },
  cut: { key: 'x', mod: true },
  copy: { key: 'c', mod: true },
  paste: { key: 'v', mod: true },
  pasteLinked: { key: 'v', mod: true, alt: true },
  duplicate: { key: 'd', mod: true },
  delete: { key: 'Delete', mod: false },
  split: { key: 'e', mod: true },
  join: { key: 'j', mod: true },
  selectAll: { key: 'a', mod: true },
};

const COMMANDS = Object.keys(KEYS) as EditCommand[];

export function isEditCommand(value: unknown): value is EditCommand {
  return typeof value === 'string' && (COMMANDS as string[]).includes(value);
}

/** The command a keydown is, or null. Backspace deletes too. */
export function commandOfKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>): EditCommand | null {
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (!mod && (key === 'Delete' || key === 'Backspace')) return 'delete';
  if (!mod) return null;
  for (const command of COMMANDS) {
    const spec = KEYS[command];
    if (spec.mod && spec.key === key && !!spec.shift === e.shiftKey && !!spec.alt === e.altKey) return command;
  }
  return null;
}

/** A field that takes typed text. A slider, a checkbox, a button and a menu are not: they keep focus after a click. */
export function isTextField(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset'].includes(el.type);
  return el instanceof HTMLElement && (el.isContentEditable || el.contentEditable === 'true');
}

/**
 * Whether a key belongs to an input method that is putting a word together (Japanese, Chinese, Korean): its Enter takes the
 * word and its Escape drops it; neither is meant for the field. Safari says so by the key code alone. Android's keyboard
 * counts every word as one until a space follows, and its Enter is the key itself (13), meant for the field.
 */
export function isComposingKey(e: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return e.keyCode === 229 || (e.isComposing && !(e.keyCode === 13 && /Android/.test(navigator.userAgent)));
}

const isMac = (): boolean => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);

export interface EditCommandRouterDeps {
  /** The standard editing command (main's `app:edit-native`). */
  native: (command: EditCommand) => Promise<unknown>;
  /** Undo and Redo of the song. */
  song: (command: 'undo' | 'redo') => void;
  /** S-390: told of each keydown the page handled itself (the bus records it for its dedupe). */
  onHandled?: (command: EditCommand) => void;
  now?: () => number;
  doc?: Document;
}

export class EditCommandRouter {
  private lastHandled: { command: EditCommand; at: number } | null = null;
  private readonly dispatched = new WeakSet<Event>();
  private readonly now: () => number;
  private readonly doc: Document;

  constructor(private readonly deps: EditCommandRouterDeps) {
    this.now = deps.now ?? ((): number => Date.now());
    this.doc = deps.doc ?? document;
  }

  /** Watch the page's own keydowns (bubble phase: after React's handlers). */
  readonly onKeyDown = (e: KeyboardEvent): void => {
    if (this.dispatched.has(e) || !e.defaultPrevented) return;
    const command = commandOfKey(e);
    if (command) {
      this.lastHandled = { command, at: this.now() };
      this.deps.onHandled?.(command);
    }
  };

  /**
   * Route one menu command. `wasJustHandled` (S-390, the bus's dedupe) replaces the router's own window when given.
   */
  route(command: EditCommand, wasJustHandled?: () => boolean): EditRoute {
    const active = this.doc.activeElement;
    const pane = active instanceof Element ? active.closest(ARRANGEMENT_PANE) : null;
    const editor = pane && !isTextField(active) ? pane.querySelector<HTMLElement>(ARRANGEMENT_EDITOR)
      ?? (command === 'undo' || command === 'redo' ? pane.querySelector<HTMLElement>(OWN_UNDO) : null) : null;
    const alreadyRan = (): boolean => {
      const last = this.lastHandled;
      const handled = wasJustHandled ? wasJustHandled() : last !== null && last.command === command && this.now() - last.at < DEDUPE_MS;
      if (handled) this.lastHandled = null;
      return handled;
    };
    if (editor) {
      if (alreadyRan()) return 'ignored';
      const spec = KEYS[command];
      const mac = isMac();
      const event = new KeyboardEvent('keydown', {
        key: spec.key,
        metaKey: spec.mod && mac,
        ctrlKey: spec.mod && !mac,
        shiftKey: !!spec.shift,
        altKey: !!spec.alt,
        bubbles: true,
        cancelable: true,
      });
      this.dispatched.add(event);
      editor.dispatchEvent(event);
      return 'arrangement';
    }
    // A window on top with keys of its own keeps them; a text field undoes its text.
    const ownKeys = active instanceof Element && !pane && active.closest('[data-own-shortcuts]') !== null;
    if ((command === 'undo' || command === 'redo') && !isTextField(active) && !ownKeys) {
      if (alreadyRan()) return 'ignored';
      this.deps.song(command);
      return 'song';
    }
    // The arrangement editor's own commands: nothing to do anywhere else.
    if (command === 'pasteLinked' || command === 'duplicate' || command === 'split' || command === 'join') return 'ignored';
    void this.deps.native(command).catch((err: unknown) => console.warn('[EditMenu] native command failed:', err));
    return 'native';
  }
}

/**
 * Install the router for this window: the menu's commands in, the page's
 * keydowns watched. Returns the uninstall. No-op without the bridge.
 */
export function installEditCommandRouter(): () => void {
  const api = typeof window !== 'undefined' ? window.electronAPI?.editMenu : undefined;
  if (!api?.onCommand) return (): void => undefined;
  const bus = commandBus();
  const router = new EditCommandRouter({
    native: (command: EditCommand): Promise<boolean> => api.native(command),
    song: (command): void => { void bus.dispatch(`ui.history.${command}`, {}, { source: 'menu' }); },
    onHandled: (command: EditCommand): void => bus.markHandled(`ui.edit.${command}`, {}, 'keyboard'),
  });
  const releaseRoute = setEditRoute((command: EditMenuCommand, wasJustHandled: () => boolean): string => router.route(command, wasJustHandled));
  window.addEventListener('keydown', router.onKeyDown);
  const off = api.onCommand((command: string): void => {
    if (isEditCommand(command)) void bus.dispatch(`ui.edit.${command}`, {}, { source: 'menu' });
  });
  return (): void => {
    window.removeEventListener('keydown', router.onKeyDown);
    off();
    releaseRoute();
  };
}
