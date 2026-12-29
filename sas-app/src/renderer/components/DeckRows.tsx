import React, { useEffect } from 'react';

import { TRANSPORT_CONTEXT_ATTR, useTransportContext } from '../commands/transport-context';
import { useCommandTarget } from '../commands/registry';
import type { UseDeckRowResizeReturn } from '../hooks/useDeckColumnResize';
import { CollapsedRowStrip, DeckCollapseToggle } from './DeckCollapseToggle';
import { DeckResizeHandle } from './DeckResizeHandle';

/**
 * The workstation's two rows (D10, S-061): the composer on top, the arranger
 * at the bottom, with the drag handle between them. Either row can fold to a
 * strip (S-095, D-047) — its content stays MOUNTED, hidden by CSS, so plugin
 * panels, engine subscriptions and editor state survive and reopening is
 * instant. ⌘⌥↑ / ⌘⌥↓ (Ctrl+Alt elsewhere) move the divider a step.
 */
interface DeckRowsProps {
  layout: UseDeckRowResizeReturn;
  /** The composer, given its hide toggle for its header. */
  top: (toggle: React.ReactNode) => React.ReactNode;
  /** The arranger, given its hide toggle for its header. */
  bottom: (toggle: React.ReactNode) => React.ReactNode;
}

export function DeckRows({ layout, top, bottom }: DeckRowsProps): React.ReactElement {
  const { collapsed, isDragging, containerRef, startDrag, toggleCollapse, openRow, rowStyle, nudge } = layout;

  // D-505 (D-499 headless): `ui.arranger.setOpen` shows / hides the arranger row through the same handlers as its toggle.
  useCommandTarget('rows', {
    arrangerOpen: (): boolean => collapsed !== 'bottom',
    setArrangerOpen: (open: boolean): void => {
      if (open) openRow('bottom');
      else if (collapsed !== 'bottom') toggleCollapse('bottom');
    },
    arrangerToggle: (): Element | null => document.querySelector('[data-testid="workstation-row-arrangement"]'),
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      nudge(e.key === 'ArrowUp' ? 'up' : 'down');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nudge]);

  // S-419: each row names its transport context (Space plays/stops the one last clicked or focused); the active
  // row carries a faint accent line on its left edge.
  const activeTransport = useTransportContext();
  const rowClass = `flex flex-col overflow-hidden min-h-0 ${!isDragging ? 'transition-[height] duration-300' : ''}`;
  const activeMark = 'shadow-[inset_2px_0_0_0_rgba(224,169,88,0.42)]';
  const transportProps = (context: 'scene' | 'arrangement'): Record<string, string> => ({
    [TRANSPORT_CONTEXT_ATTR]: context,
    'data-transport-active': activeTransport === context ? 'true' : 'false',
  });
  return (
    <div
      ref={containerRef}
      className={`flex flex-col flex-1 min-h-0 ${isDragging ? 'cursor-row-resize' : ''}`}
      style={isDragging ? { userSelect: 'none' } : undefined}
      data-testid="workstation-rows"
    >
      <div
        className={`${rowClass} max-sm:data-[collapsed=true]:!h-0 ${activeTransport === 'scene' ? activeMark : ''}`}
        style={rowStyle('top')}
        data-testid="workstation-row-composition"
        data-collapsed={collapsed === 'top' ? 'true' : 'false'}
        {...transportProps('scene')}
      >
        {collapsed === 'top' && <CollapsedRowStrip row="composer" onShow={(): void => openRow('top')} />}
        <div className="flex flex-col flex-1 min-h-0" style={collapsed === 'top' ? { display: 'none' } : undefined} data-testid="workstation-row-composition-content">
          {top(<DeckCollapseToggle row="composer" collapsed={false} onToggle={(): void => toggleCollapse('top')} />)}
        </div>
      </div>

      <DeckResizeHandle handleId="top-bottom" isDragging={isDragging} onMouseDown={startDrag} />

      <div
        className={`${rowClass} ${activeTransport === 'arrangement' ? activeMark : ''}`}
        style={rowStyle('bottom')}
        data-testid="workstation-row-arrangement"
        data-collapsed={collapsed === 'bottom' ? 'true' : 'false'}
        {...transportProps('arrangement')}
      >
        {collapsed === 'bottom' && <CollapsedRowStrip row="arranger" onShow={(): void => openRow('bottom')} />}
        <div className="flex flex-col flex-1 min-h-0" style={collapsed === 'bottom' ? { display: 'none' } : undefined} data-testid="workstation-row-arrangement-content">
          {bottom(<DeckCollapseToggle row="arranger" collapsed={false} onToggle={(): void => toggleCollapse('bottom')} />)}
        </div>
      </div>
    </div>
  );
}
