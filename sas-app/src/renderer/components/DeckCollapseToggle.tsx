import React from 'react';

import { isBrowserShimActive } from '../services/browserModeAuth';

/**
 * The show / hide toggle of a workstation row (S-095, D-047): a chevron that
 * folds the row to its strip ("Hide composer") or reopens it ("Show arranger").
 * The composer folds upward, the arranger downward.
 */
export type DeckRowName = 'composer' | 'arranger';

/**
 * S-134: the shortcut as THIS platform types it — DeckRows listens for
 * (⌘ or Ctrl) + ⌥/Alt + ↑/↓, so Windows shows Ctrl+Alt, not ⌘⌥.
 */
const IS_MAC = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC');
export function foldShortcutLabel(arrow: '↑' | '↓', isMac: boolean = IS_MAC): string {
  return isMac ? `⌘⌥${arrow}` : `Ctrl+Alt+${arrow}`;
}

interface DeckCollapseToggleProps {
  row: DeckRowName;
  collapsed: boolean;
  onToggle: () => void;
  /** The words on the strip, where they are others than the row's name: who speaks to the page says what they read. */
  shown?: string;
}

export function DeckCollapseToggle({ row, collapsed, onToggle, shown }: DeckCollapseToggleProps): React.ReactElement {
  // Points the way the row will move: the composer hides up / shows down; the arranger the opposite.
  const pointsUp = row === 'composer' ? !collapsed : collapsed;
  const arrow: '↑' | '↓' = row === 'composer' ? (collapsed ? '↓' : '↑') : collapsed ? '↑' : '↓';
  const title = `${collapsed ? 'Show' : 'Hide'} ${row} (${foldShortcutLabel(arrow)})`;
  return (
    <button
      data-testid={`deck-collapse-${row}`}
      aria-label={`${collapsed ? 'Show' : 'Hide'} ${row}${shown ? `: ${shown}` : ''}`}
      aria-expanded={!collapsed}
      onClick={(e: React.MouseEvent): void => {
        e.stopPropagation();
        onToggle();
      }}
      className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 flex items-center justify-center p-1 text-sas-muted hover:text-sas-accent transition-colors"
      title={title}
    >
      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d={pointsUp ? 'M5 15l7-7 7 7' : 'M19 9l-7 7-7-7'} />
      </svg>
    </button>
  );
}

/** A folded row: its name and the show toggle (clicking the strip shows it too). */
export function CollapsedRowStrip({ row, onShow }: { row: DeckRowName; onShow: () => void }): React.ReactElement {
  const isBrowser = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const rowLabel = row === 'composer' ? 'Composer' : isBrowser ? 'Transitions & Minstrel' : 'Arranger';
  const showLabel = row === 'composer' ? 'composer' : isBrowser ? 'Transitions & Minstrel' : 'arranger';
  return (
    <div
      data-testid={`deck-collapsed-${row}`}
      className={`${row === 'composer' ? 'hidden sm:flex' : 'flex'} items-center gap-2 h-full min-h-[40px] sm:min-h-0 px-3 bg-sas-panel border-y border-sas-border cursor-pointer select-none flex-shrink-0`}
      onClick={onShow}
      title={`Show ${showLabel}`}
    >
      <span className="text-[11px] uppercase tracking-wider text-sas-muted">{rowLabel}</span>
      <div className="ml-auto">
        <DeckCollapseToggle row={row} collapsed onToggle={onShow} shown={row === 'arranger' && isBrowser ? rowLabel : undefined} />
      </div>
    </div>
  );
}
