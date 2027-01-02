import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

const CONTROLS = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function focusOn(element: HTMLElement): void {
  if (element.tabIndex < 0 && !element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1');
  element.focus();
}

/**
 * A button that is replaced by what it asked for takes the keyboard focus with it, and the next Tab starts at the top of the page.
 * This puts it on what stands there now: the `data-focus-next` in the nearest part of `area` that is left, or that part itself.
 * Never on a button: an Enter that is still held down would press it. With `step`, a new step is also shown to who is on no control.
 */
export function useKeptFocus(area: RefObject<HTMLElement | null>, step?: string): void {
  const path = useRef<HTMLElement[]>([]);
  const lastStep = useRef(step);
  useEffect(() => {
    const onFocus = ({ target }: FocusEvent): void => {
      path.current = [];
      for (let at = target as HTMLElement | null; at && area.current?.contains(at); at = at.parentElement) path.current.push(at);
    };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, [area]);
  // After every render: what was pressed may go long after the press.
  useLayoutEffect(() => {
    const stepped = lastStep.current !== step;
    lastStep.current = step;
    const now = document.activeElement;
    if (now && now !== document.body && !(stepped && now === area.current)) return;
    const gone = path.current.length > 0 && !path.current[0].isConnected;
    if (!gone && !stepped) return;
    const left = (gone ? path.current.find((one) => one.isConnected) : undefined) ?? area.current;
    if (left) focusOn(left.querySelector<HTMLElement>('[data-focus-next]') ?? left);
  });
}

/** The dialogs that are open, the upper one last: only that one keeps Tab. */
const openPanels: RefObject<HTMLElement | null>[] = [];

/** A dialog takes the keyboard when it opens, keeps Tab inside, and gives it back to what opened it. */
export function useDialogFocus(panel: RefObject<HTMLElement | null>, step?: string): void {
  useKeptFocus(panel, step);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    openPanels.push(panel);
    if (panel.current && !panel.current.contains(opener)) focusOn(panel.current);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (openPanels[openPanels.length - 1] !== panel) return;
      const [inside, now] = [panel.current, document.activeElement];
      if (event.key !== 'Tab' || !inside || (now !== document.body && !inside.contains(now))) return;
      const controls = [...inside.querySelectorAll<HTMLElement>(CONTROLS)];
      const [first, last] = [controls[0], controls[controls.length - 1]];
      const outside = !now || now === document.body || now === inside;
      const to = event.shiftKey ? (outside || now === first ? last : null) : (now === document.body || now === last ? first : null);
      if (!to) return;
      event.preventDefault();
      to.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      openPanels.splice(openPanels.lastIndexOf(panel), 1);
      if (opener?.isConnected && opener !== document.body) opener.focus();
    };
  }, [panel]);
}
