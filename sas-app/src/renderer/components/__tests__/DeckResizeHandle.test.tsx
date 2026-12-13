import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { DeckResizeHandle } from '../DeckResizeHandle';

describe('DeckResizeHandle', () => {
  const defaultProps = {
    handleId: 'top-bottom' as const,
    isDragging: false,
    onMouseDown: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders with correct testid', () => {
    render(<DeckResizeHandle {...defaultProps} />);
    expect(screen.getByTestId('deck-resize-handle-top-bottom')).toBeTruthy();
  });

  it('has col-resize cursor', () => {
    render(<DeckResizeHandle {...defaultProps} />);
    const handle = screen.getByTestId('deck-resize-handle-top-bottom');
    expect(handle.className).toContain('cursor-row-resize');
  });

  it('calls onMouseDown with handleId on mousedown', () => {
    render(<DeckResizeHandle {...defaultProps} />);
    const handle = screen.getByTestId('deck-resize-handle-top-bottom');
    fireEvent.mouseDown(handle);
    expect(defaultProps.onMouseDown).toHaveBeenCalledWith('top-bottom', expect.any(Object));
  });

  it('applies accent styling when isDragging', () => {
    render(<DeckResizeHandle {...defaultProps} isDragging={true} />);
    const handle = screen.getByTestId('deck-resize-handle-top-bottom');
    expect(handle.className).toContain('bg-sas-accent/10');
  });
});
