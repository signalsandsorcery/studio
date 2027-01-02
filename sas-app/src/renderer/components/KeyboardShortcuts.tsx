import React, { useEffect, useRef, useState } from 'react';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { installEditCommandRouter } from '../services/edit-command-router';

/** S-419 (D-223): the transport key, listed beside the shortcuts (the window's keyboard hook handles it). */
export const TRANSPORT_KEY_ROWS: ReadonlyArray<{ keys: string; description: string }> = [
  { keys: 'Space', description: 'Play/stop the active row' },
  { keys: 'Space Space', description: 'Play/stop the selected scene' },
];

const IN_ARRANGER = 'In the Arranger';

/** The keys of an editor that has the focus: Tab, or a click in it, gives it that. */
const editorKeys = (alt: string): ReadonlyArray<{ title: string; rows: ReadonlyArray<[keys: string, description: string]> }> => [
  {
    title: 'In the piano roll',
    rows: [
      ['← → ↑ ↓', 'Move the cursor'],
      ['⇧ ↑ ↓', 'Move the cursor an octave'],
      ['Enter', 'Add or remove the note at the cursor'],
      [`${alt} ← → ↑ ↓`, 'Move the note'],
      ['⇧ ← →', 'Make the note shorter or longer'],
    ],
  },
  {
    title: IN_ARRANGER,
    rows: [
      ['← →', 'Choose a section'],
      ['⇧ ← →', 'Choose more sections'],
      ['Home End', 'Choose the first or last section'],
      [`${alt} ← →`, 'Move the chosen sections'],
      ['F2', 'Rename the section'],
      ['Delete', 'Remove the chosen sections'],
    ],
  },
];

const KeyboardShortcuts: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const shortcuts = useKeyboardShortcuts();

  // The Edit menu's commands (S-099): the arrangement editor when it has focus, else standard editing.
  useEffect(() => installEditCommandRouter(), []);

  useEffect(() => {
    const handleShowShortcuts = () => setIsOpen(true);
    const handleCloseModals = () => setIsOpen(false);

    window.addEventListener('showShortcuts', handleShowShortcuts);
    window.addEventListener('closeModals', handleCloseModals);

    return () => {
      window.removeEventListener('showShortcuts', handleShowShortcuts);
      window.removeEventListener('closeModals', handleCloseModals);
    };
  }, []);

  // The list takes the focus, so Escape closes it wherever the musician was, and gives it back.
  const listRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!isOpen) return undefined;
    const from = document.activeElement;
    listRef.current?.focus();
    return () => { if (from instanceof HTMLElement) from.focus(); };
  }, [isOpen]);

  if (!isOpen) return null;

  const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
  // The Arranger's timeline is on Desktop only (ArrangementPane): the Web lists no keys for it.
  const editors = editorKeys(isMac ? '⌥' : 'Alt').filter(({ title }) => title !== IN_ARRANGER || !isBrowserShimActive(window.electronAPI));
  const cmdKey = isMac ? '⌘' : 'Ctrl';

  const formatShortcut = (shortcut: any) => {
    const keys = [];
    if (shortcut.cmd) keys.push(cmdKey);
    if (shortcut.ctrl && !shortcut.cmd) keys.push('Ctrl');
    if (shortcut.shift) keys.push('⇧');
    if (shortcut.alt) keys.push(isMac ? '⌥' : 'Alt');
    keys.push(shortcut.key === 'Escape' ? 'Esc' : shortcut.key.toUpperCase());
    return keys.join(isMac ? '' : '+');
  };

  return (
    <div
      ref={listRef}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          // Two stops, the list (the arrow keys scroll it) and Close: Tab goes from one to the other, never behind the window.
          event.preventDefault();
          (document.activeElement === closeRef.current ? rowsRef : closeRef).current?.focus();
          return;
        }
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        setIsOpen(false);
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) setIsOpen(false);
      }}
      className="fixed inset-0 sas-modal-backdrop flex items-center justify-center z-50 p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
      data-testid="keyboard-shortcuts"
    >
      <div className="sas-modal-frame rounded-xl sm:rounded-lg max-w-lg w-full mx-2 max-h-[88dvh] flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-sas-border/80 flex items-center justify-between flex-shrink-0">
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass mb-0.5">
              ✦ Lab Controls
            </div>
            <h2 className="text-lg sm:text-xl font-display tracking-wide text-sas-text">Keyboard Shortcuts</h2>
          </div>
          <button
            ref={closeRef}
            onClick={() => setIsOpen(false)}
            aria-label="Close"
            className="w-8 h-8 flex items-center justify-center rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div ref={rowsRef} tabIndex={0} role="group" aria-label="All shortcuts" className="px-6 py-4 overflow-y-auto flex-1">
          <div className="divide-y divide-sas-border/50">
            {shortcuts.map((shortcut, index) => (
              <div key={index} className="flex items-center justify-between gap-4 py-2.5">
                <span className="text-xs sm:text-sm text-sas-text">{shortcut.description}</span>
                <kbd className="sas-keycap shrink-0">
                  {formatShortcut(shortcut)}
                </kbd>
              </div>
            ))}
            <div className="flex items-center justify-between gap-4 py-2.5">
              <span className="text-xs sm:text-sm text-sas-text">Make the Arranger larger or smaller</span>
              <kbd className="sas-keycap shrink-0">
                {isMac ? '⌘⌥↑ ⌘⌥↓' : 'Ctrl+Alt+↑ Ctrl+Alt+↓'}
              </kbd>
            </div>
            {TRANSPORT_KEY_ROWS.map((row) => (
              <div key={row.keys} className="flex items-center justify-between gap-4 py-2.5" data-testid="shortcut-transport-row">
                <span className="text-xs sm:text-sm text-sas-text">{row.description}</span>
                <kbd className="sas-keycap shrink-0">
                  {row.keys}
                </kbd>
              </div>
            ))}
          </div>

          {editors.map(({ title, rows }) => (
            <section key={title} aria-label={title} className="mt-5">
              <h3 className="text-[11px] font-mono uppercase tracking-[0.16em] text-sas-brass pb-2 border-b border-sas-border/70">
                {title}
              </h3>
              <div className="divide-y divide-sas-border/50">
                {rows.map(([keys, description]) => (
                  <div key={keys} className="flex items-center justify-between gap-4 py-2.5">
                    <span className="text-xs sm:text-sm text-sas-muted">{description}</span>
                    <kbd className="sas-keycap shrink-0">{keys}</kbd>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>

        <div className="px-6 py-3 border-t border-sas-border/80 bg-sas-bg/50 text-center flex-shrink-0">
          <p className="text-xs text-sas-muted">
            Press <kbd className="sas-keycap mx-1">Esc</kbd> to close
          </p>
        </div>
      </div>
    </div>
  );
};

export default KeyboardShortcuts;