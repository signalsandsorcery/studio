import React, { useEffect, useState } from 'react';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { installEditCommandRouter } from '../services/edit-command-router';

/** S-419 (D-223): the transport key, listed beside the shortcuts (the window's keyboard hook handles it). */
export const TRANSPORT_KEY_ROWS: ReadonlyArray<{ keys: string; description: string }> = [
  { keys: 'Space', description: 'Play/stop the active row' },
  { keys: 'Space Space', description: 'Play/stop the selected scene' },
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

  if (!isOpen) return null;

  const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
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
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50" role="dialog" aria-modal="true" aria-label="Keyboard Shortcuts" data-testid="keyboard-shortcuts">
      <div className="bg-white rounded-lg shadow-xl max-w-lg w-full mx-4">
        <div className="p-6 border-b">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold text-gray-900">Keyboard Shortcuts</h2>
            <button
              onClick={() => setIsOpen(false)}
              aria-label="Close"
              className="text-gray-400 hover:text-gray-600"
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
        
        <div className="p-6">
          <div className="space-y-3">
            {shortcuts.map((shortcut, index) => (
              <div key={index} className="flex items-center justify-between py-2">
                <span className="text-sm text-gray-700">{shortcut.description}</span>
                <kbd className="px-2 py-1 text-xs font-semibold text-gray-800 bg-gray-100 border border-gray-200 rounded-lg">
                  {formatShortcut(shortcut)}
                </kbd>
              </div>
            ))}
            <div className="flex items-center justify-between py-2">
              <span className="text-sm text-gray-700">Make the Arranger larger or smaller</span>
              <kbd className="px-2 py-1 text-xs font-semibold text-gray-800 bg-gray-100 border border-gray-200 rounded-lg">
                {isMac ? '⌘⌥↑ ⌘⌥↓' : 'Ctrl+Alt+↑ Ctrl+Alt+↓'}
              </kbd>
            </div>
            {TRANSPORT_KEY_ROWS.map((row) => (
              <div key={row.keys} className="flex items-center justify-between py-2" data-testid="shortcut-transport-row">
                <span className="text-sm text-gray-700">{row.description}</span>
                <kbd className="px-2 py-1 text-xs font-semibold text-gray-800 bg-gray-100 border border-gray-200 rounded-lg">
                  {row.keys}
                </kbd>
              </div>
            ))}
          </div>
          
          <div className="mt-6 pt-6 border-t text-center">
            <p className="text-sm text-gray-500">
              Press <kbd className="px-2 py-1 text-xs font-semibold text-gray-800 bg-gray-100 border border-gray-200 rounded">Esc</kbd> to close
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default KeyboardShortcuts;