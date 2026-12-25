import { useCallback, useEffect, useRef, useState } from 'react';

/** Whether the element is on the screen: drawn, not in a closed panel or scrolled away, and the window not hidden. */
export function useShown(): { ref: (element: HTMLElement | null) => void; shown: boolean } {
  const [windowShown, setWindowShown] = useState(() => !document.hidden);
  const [onScreen, setOnScreen] = useState(false);
  const observer = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    const look = (): void => setWindowShown(!document.hidden);
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);

  const ref = useCallback((element: HTMLElement | null): void => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setOnScreen(element !== null);
      return;
    }
    observer.current = new IntersectionObserver((entries) => setOnScreen(entries[entries.length - 1].isIntersecting));
    observer.current.observe(element);
  }, []);

  return { ref, shown: windowShown && onScreen };
}
