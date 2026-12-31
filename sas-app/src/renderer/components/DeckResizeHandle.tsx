import React from 'react';
import type { ResizeHandleId } from '../hooks/useDeckColumnResize';

interface DeckResizeHandleProps {
  handleId: ResizeHandleId;
  isDragging: boolean;
  onMouseDown: (handleId: ResizeHandleId, event: React.MouseEvent) => void;
}

export function DeckResizeHandle({
  handleId,
  isDragging,
  onMouseDown,
}: DeckResizeHandleProps): React.ReactElement {
  return (
    <div
      data-testid={`deck-resize-handle-${handleId}`}
      className={`
        hidden sm:flex h-[6px] w-full flex-shrink-0 cursor-row-resize
        items-center justify-center
        ${isDragging ? 'bg-sas-accent/10' : 'hover:bg-sas-accent/10'}
      `}
      onMouseDown={(e: React.MouseEvent) => onMouseDown(handleId, e)}
    >
      <div
        className={`
          h-px w-full
          ${isDragging ? 'bg-sas-accent' : 'bg-sas-border hover:bg-sas-accent'}
          transition-colors duration-150
        `}
      />
    </div>
  );
}
