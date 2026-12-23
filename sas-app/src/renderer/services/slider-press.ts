/**
 * One press of a slider, from pointer-down to release, is one Undo step: however long it lasts and however long it
 * rests on the way. The page mints the step's token at pointer-down and the doors a slider writes through send it with
 * every value of that press (as a contract description does with its saves, shared/utils/page-undo-step.ts). Nothing
 * here waits or guesses from time.
 *
 * - The press stays the current one until the next pointer-down or key press, because a slider sends its last value a
 *   moment after the release.
 * - The first slider door called takes the press: a write to another track in the meantime (an import that finishes, a
 *   panel that sets a level by itself) is not part of the drag.
 * - The second press of a double-click (a slider's reset) belongs to the first one.
 * - A slider moved with the keyboard, or by a caller that is no pointer, has no token; the main process then joins
 *   quick changes as before (core-fader-coalescer.ts).
 */
import { newPageUndoStep } from '../../shared/utils/page-undo-step';

interface Press {
  slider: Element;
  step: string;
  /** What this press writes: the door and its target, once it has written. */
  door: string | null;
}

let current: Press | null = null;
let before: Press | null = null;

function sliderAt(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest('input[type="range"]:not(:disabled)') : null;
}

/** Watches the page's pointer; call once per page. Returns the way to stop. */
export function watchSliderPresses(page: Document = document): () => void {
  const press = (e: Event): void => {
    const slider = sliderAt(e.target);
    before = current;
    current = slider === null ? null : { slider, step: newPageUndoStep(), door: null };
  };
  // Only a mouse event counts the clicks; it comes right after its pointer-down.
  const repeated = (e: MouseEvent): void => {
    if (e.detail > 1 && before !== null && current !== null && before.slider === current.slider) current = before;
  };
  const key = (): void => {
    current = null;
  };
  // Capture: a panel may stop these events from travelling further.
  page.addEventListener('pointerdown', press, true);
  page.addEventListener('mousedown', repeated, true);
  page.addEventListener('keydown', key, true);
  return (): void => {
    page.removeEventListener('pointerdown', press, true);
    page.removeEventListener('mousedown', repeated, true);
    page.removeEventListener('keydown', key, true);
    current = before = null;
  };
}

/** The undo step of a slider's value sent through `door` (the method and its target), or undefined outside a press. */
export function sliderStep(door: string): string | undefined {
  if (current === null) return undefined;
  current.door ??= door;
  return current.door === door ? current.step : undefined;
}

/** The host methods a panel's sliders write through; each takes its track or scene as the first argument. */
const SLIDER_METHODS: ReadonlySet<string> = new Set([
  'setTrackVolume',
  'setTrackPan',
  'setPanelBusVolume',
  'setPanelBusSidechain',
  'setPanelBusMotion',
]);

/** The undo step of one plugin host call: only for the methods above. */
export function hostSliderStep(pluginId: string, method: string, args: readonly unknown[]): string | undefined {
  if (!SLIDER_METHODS.has(method) || typeof args[0] !== 'string') return undefined;
  return sliderStep(`${pluginId}\u0000${method}\u0000${args[0]}`);
}

/**
 * The undo step of an edit a panel writes later and through several methods (`PluginHost.asOneUndoStep`): the press's
 * for every value of one press, else a new one, so an edit without a pointer is still one step.
 */
export function editStep(pluginId: string): string {
  return sliderStep(`${pluginId}\u0000edit`) ?? newPageUndoStep();
}
