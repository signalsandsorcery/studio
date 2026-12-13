/**
 * SDK ConfirmDialog — the reusable styled "are you sure?" modal that guards
 * destructive actions (first consumer: track delete). sas-app consumes the
 * built SDK via the @signalsandsorcery/plugin-sdk file: dep, so this exercises
 * the shipped dist exactly as the panels do.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { ConfirmDialog } from '@signalsandsorcery/plugin-sdk';

describe('ConfirmDialog', () => {
  it('renders nothing when closed', () => {
    render(
      <ConfirmDialog
        open={false}
        title="Delete track?"
        message="gone forever"
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
      />,
    );
    expect(screen.queryByTestId('confirm-dialog-overlay')).toBeNull();
    expect(screen.queryByText('Delete track?')).toBeNull();
  });

  it('renders title, message, and both buttons when open', () => {
    render(
      <ConfirmDialog
        open
        title="Delete track?"
        message="This cannot be undone."
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
      />,
    );
    expect(screen.getByTestId('confirm-dialog-modal')).toBeTruthy();
    expect(screen.getByTestId('confirm-dialog-title').textContent).toBe('Delete track?');
    expect(screen.getByTestId('confirm-dialog-message').textContent).toContain('cannot be undone');
    // Default labels.
    expect(screen.getByTestId('confirm-dialog-confirm').textContent).toBe('Delete');
    expect(screen.getByTestId('confirm-dialog-cancel').textContent).toBe('Cancel');
  });

  it('honors custom labels', () => {
    render(
      <ConfirmDialog
        open
        title="Discard changes?"
        message="x"
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
      />,
    );
    expect(screen.getByTestId('confirm-dialog-confirm').textContent).toBe('Discard');
    expect(screen.getByTestId('confirm-dialog-cancel').textContent).toBe('Keep editing');
  });

  it('fires onConfirm (and not onCancel) when the confirm button is clicked', () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    render(
      <ConfirmDialog open title="t" message="m" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('fires onCancel (and not onConfirm) when the cancel button is clicked', () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    render(
      <ConfirmDialog open title="t" message="m" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('cancels on a backdrop click but not on a click inside the modal box', () => {
    const onCancel = jest.fn();
    render(<ConfirmDialog open title="t" message="m" onConfirm={jest.fn()} onCancel={onCancel} />);

    // Click inside the modal box → no cancel (stopPropagation).
    fireEvent.click(screen.getByTestId('confirm-dialog-modal'));
    expect(onCancel).not.toHaveBeenCalled();

    // Click the backdrop overlay → cancel.
    fireEvent.click(screen.getByTestId('confirm-dialog-overlay'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('cancels on Escape', () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    render(<ConfirmDialog open title="t" message="m" onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('focuses the Cancel button on open so a reflexive Enter dismisses, not deletes', () => {
    render(<ConfirmDialog open title="t" message="m" onConfirm={jest.fn()} onCancel={jest.fn()} />);
    expect(document.activeElement).toBe(screen.getByTestId('confirm-dialog-cancel'));
  });
});
