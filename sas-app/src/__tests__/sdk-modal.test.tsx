/**
 * SDK Modal — the shared overlay primitive that portals every SDK modal to
 * <body> at a top z-tier, so a dialog declared inside a plugin's accordion
 * section can't be painted under a neighbouring panel (the "import modal
 * invisible on a later open" bug). sas-app consumes the built SDK via the
 * @signalsandsorcery/plugin-sdk file: dep, so this exercises the shipped dist.
 */
import { useRef } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Modal } from '@signalsandsorcery/plugin-sdk';

function Box(): React.ReactElement {
  // Mirrors how callers wrap their dialog box: inside-clicks must not close.
  return (
    <div data-testid="m-box" onClick={(e) => e.stopPropagation()}>
      contents
    </div>
  );
}

describe('Modal (SDK overlay primitive)', () => {
  it('renders nothing when closed', () => {
    render(<Modal open={false} onClose={jest.fn()} testIdPrefix="m"><Box /></Modal>);
    expect(screen.queryByTestId('m-overlay')).toBeNull();
    expect(screen.queryByTestId('m-box')).toBeNull();
  });

  it('portals the overlay to <body>, escaping the caller\'s container (the under-a-panel fix)', () => {
    const { container } = render(<Modal open onClose={jest.fn()} testIdPrefix="m"><Box /></Modal>);
    const overlay = screen.getByTestId('m-overlay');
    // The whole point of the primitive: the overlay leaves the subtree it was
    // declared in (where an accordion stacking context would trap it).
    expect(container.querySelector('[data-testid="m-overlay"]')).toBeNull();
    expect(overlay.parentElement).toBe(document.body);
  });

  it('sits at a top z-tier (above z-50 panels/dropdowns, below the toast tier)', () => {
    render(<Modal open onClose={jest.fn()} testIdPrefix="m"><Box /></Modal>);
    expect(screen.getByTestId('m-overlay').className).toContain('z-[1000]');
  });

  it('closes on a backdrop click but not on a click inside the box', () => {
    const onClose = jest.fn();
    render(<Modal open onClose={onClose} testIdPrefix="m"><Box /></Modal>);

    fireEvent.click(screen.getByTestId('m-box'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('m-overlay'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on a backdrop click when closeOnBackdrop is false', () => {
    const onClose = jest.fn();
    render(<Modal open onClose={onClose} closeOnBackdrop={false} testIdPrefix="m"><Box /></Modal>);
    fireEvent.click(screen.getByTestId('m-overlay'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape, unless closeOnEscape is false', () => {
    const onClose = jest.fn();
    const { rerender } = render(<Modal open onClose={onClose} testIdPrefix="m"><Box /></Modal>);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    rerender(<Modal open onClose={onClose} closeOnEscape={false} testIdPrefix="m"><Box /></Modal>);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('focuses initialFocusRef on open', () => {
    function WithFocus(): React.ReactElement {
      const ref = useRef<HTMLButtonElement>(null);
      return (
        <Modal open onClose={jest.fn()} testIdPrefix="m" initialFocusRef={ref}>
          <button ref={ref} data-testid="m-focus">ok</button>
        </Modal>
      );
    }
    render(<WithFocus />);
    expect(document.activeElement).toBe(screen.getByTestId('m-focus'));
  });
});
