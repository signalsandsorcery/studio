import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ProjectLoadingOverlay } from '../ProjectLoadingOverlay';

describe('ProjectLoadingOverlay', () => {
  it('renders overlay when visible is true', () => {
    render(<ProjectLoadingOverlay visible={true} />);

    expect(screen.getByTestId('project-loading-overlay')).toBeTruthy();
    expect(screen.getByText('Loading project...')).toBeTruthy();
    cleanup();
    render(<ProjectLoadingOverlay visible={true} saving />);
    expect(screen.getByText(/^Saving the project in its new place\./)).toBeTruthy();
    cleanup();
    render(<ProjectLoadingOverlay visible={true} saving here progress={{ doneBytes: 1e6, totalBytes: 4e6 }} />);
    expect(screen.getByText(/^Copying the project to this computer\./)).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Copying' })).toBeTruthy();
  });

  it('does not render when visible is false', () => {
    render(<ProjectLoadingOverlay visible={false} />);

    expect(screen.queryByTestId('project-loading-overlay')).toBeNull();
  });

  it('contains a spinner element', () => {
    render(<ProjectLoadingOverlay visible={true} />);

    const overlay = screen.getByTestId('project-loading-overlay');
    const spinner = overlay.querySelector('.sas-spin-cw');
    expect(spinner).toBeTruthy();
  });

  describe('while a Save As copies', () => {
    const cancelSaveAs = jest.fn();
    const button = (): HTMLButtonElement => screen.getByTestId('project-saving-cancel') as HTMLButtonElement;
    beforeEach(() => { cancelSaveAs.mockReset(); Object.assign(window, { electronAPI: { binding: { cancelSaveAs } } }); });
    afterEach(() => { Object.assign(window, { electronAPI: undefined }); });

    it('shows how far it is, and no way out once the copy is whole', () => {
      const { rerender } = render(<ProjectLoadingOverlay visible saving />);
      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(button().disabled).toBe(false);
      rerender(<ProjectLoadingOverlay visible saving progress={{ doneBytes: 1.25e9, totalBytes: 5e9 }} />);
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');
      expect(screen.getByTestId('project-saving-progress').textContent).toBe('1.3 of 5.0 GB');
      rerender(<ProjectLoadingOverlay visible saving progress={{ doneBytes: 2e6, totalBytes: 8e6 }} />);
      expect(screen.getByTestId('project-saving-progress').textContent).toBe('2.0 of 8.0 MB');
      rerender(<ProjectLoadingOverlay visible saving progress={{ doneBytes: 8e6, totalBytes: 8e6 }} />);
      expect(screen.getByTestId('project-saving-progress').textContent).toBe('Finishing…');
      expect(button().disabled).toBe(true);
    });

    it('Cancel is pressed once, and can be pressed again when it could not be done', async () => {
      cancelSaveAs.mockResolvedValueOnce({ success: false, error: 'The engine is gone.' }).mockResolvedValueOnce({ success: true, ended: true });
      render(<ProjectLoadingOverlay visible saving />);
      await act(async () => { fireEvent.click(button()); });
      expect(screen.getByRole('alert').textContent).toBe('The engine is gone.');
      expect(button().disabled).toBe(false);
      await act(async () => { fireEvent.click(button()); });
      expect(button().textContent).toBe('Cancelling…');
      expect(button().disabled).toBe(true);
      expect(cancelSaveAs).toHaveBeenCalledTimes(2);
    });

    it('a project that opens has neither, nor has a host that cannot end it', () => {
      const { rerender } = render(<ProjectLoadingOverlay visible />);
      expect(screen.queryByTestId('project-saving-cancel')).toBeNull();
      Object.assign(window, { electronAPI: { binding: {} } });
      rerender(<ProjectLoadingOverlay visible saving />);
      expect(screen.queryByTestId('project-saving-cancel')).toBeNull();
    });
  });
});
