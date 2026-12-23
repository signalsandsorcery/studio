import React, { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Windows and Linux: the app draws its own title bar there, so the system shows no menu bar. This button opens the
 * application menu itself (the one the Mac has at the top of the screen) as the system's own pop-up menu: arrows, Escape
 * and a screen reader work in it as in every menu. Alt pressed and let go alone, or F10, opens it too.
 */
export const AppMenuButton: React.FC = () => {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  const show = useCallback(async (): Promise<void> => {
    if (!button.current) return;
    const at = button.current.getBoundingClientRect();
    setOpen(true);
    try {
      await window.electronAPI.window.showMenu(at.left, at.bottom); // answers when the menu is closed
    } catch (error) {
      console.error('The menu could not be opened:', error);
    } finally {
      setOpen(false);
    }
  }, []);

  useEffect(() => {
    // Alt is also held for something: Alt + arrows, Alt + wheel, Alt while dragging, Alt + Tab.
    let alone = false;
    const used = (): void => { alone = false; };
    const down = (event: KeyboardEvent): void => {
      alone = event.key === 'Alt' && !event.ctrlKey && !event.shiftKey && !event.metaKey && (alone || !event.repeat);
      if (event.key === 'F10' && !event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
        event.preventDefault();
        void show();
      }
    };
    const up = (event: KeyboardEvent): void => {
      if (event.key === 'Alt' && alone) {
        event.preventDefault();
        void show();
      }
      alone = false;
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('pointerdown', used, true);
    window.addEventListener('wheel', used, { capture: true, passive: true });
    window.addEventListener('blur', used);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('pointerdown', used, true);
      window.removeEventListener('wheel', used, true);
      window.removeEventListener('blur', used);
    };
  }, [show]);

  return (
    <button
      ref={button}
      type="button"
      onClick={() => void show()}
      aria-label="Menu"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-keyshortcuts="F10"
      title="Menu (Alt)"
      className="no-drag w-10 h-9 hover:bg-sas-panel-alt transition-colors flex items-center justify-center text-sas-muted hover:text-sas-text"
    >
      <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
        <path d="M3 4h14v2H3zM3 9h14v2H3zM3 14h14v2H3z" />
      </svg>
    </button>
  );
};
