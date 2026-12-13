/**
 * Unit tests for ImportSamplesButton component
 *
 * Tests cover:
 * - Rendering the import button
 * - Click handler triggering directory picker
 * - Import flow (directory selection → import)
 * - Disabled state
 * - Import completion callback
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ImportSamplesButton, ImportSamplesButtonProps, ImportResult } from '../ImportSamplesButton';

// Mock window.electronAPI
const mockInvoke = jest.fn();
Object.defineProperty(window, 'electronAPI', {
  value: {
    invoke: mockInvoke,
  },
  writable: true,
});

// Helper to create default props
function createDefaultProps(overrides: Partial<ImportSamplesButtonProps> = {}): ImportSamplesButtonProps {
  return {
    onImportComplete: jest.fn(),
    disabled: false,
    ...overrides,
  };
}

describe('ImportSamplesButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('rendering', () => {
    it('renders with the correct test ID', () => {
      render(<ImportSamplesButton {...createDefaultProps()} />);

      expect(screen.getByTestId('import-samples-button')).toBeTruthy();
    });

    it('renders with "Import" text', () => {
      render(<ImportSamplesButton {...createDefaultProps()} />);

      expect(screen.getByText('Import')).toBeTruthy();
    });

    it('has correct title for tooltip', () => {
      render(<ImportSamplesButton {...createDefaultProps()} />);

      const button = screen.getByTestId('import-samples-button');
      expect(button.getAttribute('title')).toBe('Import samples from folder');
    });
  });

  describe('click handler', () => {
    it('opens directory picker when clicked', async () => {
      mockInvoke.mockResolvedValueOnce(null); // User cancels

      render(<ImportSamplesButton {...createDefaultProps()} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      expect(mockInvoke).toHaveBeenCalledWith('dialog:select-directory', {
        title: 'Select Samples Folder',
        buttonLabel: 'Import',
      });
    });

    it('does nothing when user cancels directory selection', async () => {
      const onImportComplete = jest.fn();
      mockInvoke.mockResolvedValueOnce(null); // User cancels

      render(<ImportSamplesButton {...createDefaultProps({ onImportComplete })} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(onImportComplete).not.toHaveBeenCalled();
    });

    it('triggers import when directory is selected', async () => {
      const importResult: ImportResult = {
        success: true,
        imported: 5,
        skipped: 2,
        errors: [],
      };

      mockInvoke
        .mockResolvedValueOnce('/path/to/samples') // Directory selection
        .mockResolvedValueOnce(importResult); // Import result

      render(<ImportSamplesButton {...createDefaultProps()} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(2);
      });

      expect(mockInvoke).toHaveBeenNthCalledWith(
        2,
        'sample-library:import-directory',
        '/path/to/samples'
      );
    });

    it('calls onImportComplete with result after successful import', async () => {
      const onImportComplete = jest.fn();
      const importResult: ImportResult = {
        success: true,
        imported: 5,
        skipped: 2,
        errors: [],
      };

      mockInvoke
        .mockResolvedValueOnce('/path/to/samples')
        .mockResolvedValueOnce(importResult);

      render(<ImportSamplesButton {...createDefaultProps({ onImportComplete })} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      await waitFor(() => {
        expect(onImportComplete).toHaveBeenCalledWith(importResult);
      });
    });
  });

  describe('disabled state', () => {
    it('is disabled when disabled prop is true', () => {
      render(<ImportSamplesButton {...createDefaultProps({ disabled: true })} />);

      const button = screen.getByTestId('import-samples-button') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it('does not trigger import when disabled', async () => {
      render(<ImportSamplesButton {...createDefaultProps({ disabled: true })} />);

      fireEvent.click(screen.getByTestId('import-samples-button'));

      // Should not call invoke
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('applies disabled styling', () => {
      render(<ImportSamplesButton {...createDefaultProps({ disabled: true })} />);

      const button = screen.getByTestId('import-samples-button');
      expect(button.className).toContain('cursor-not-allowed');
    });
  });

  describe('importing state', () => {
    it('returns to normal state after import completes', async () => {
      const importResult: ImportResult = {
        success: true,
        imported: 5,
        skipped: 0,
        errors: [],
      };

      mockInvoke
        .mockResolvedValueOnce('/path/to/samples')
        .mockResolvedValueOnce(importResult);

      render(<ImportSamplesButton {...createDefaultProps()} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      // Wait for both calls to complete and button to return to normal
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(2);
      });

      // Check button is back to normal state
      await waitFor(() => {
        expect(screen.getByText('Import')).toBeTruthy();
        const button = screen.getByTestId('import-samples-button') as HTMLButtonElement;
        expect(button.disabled).toBe(false);
      });
    });
  });

  describe('error handling', () => {
    it('handles errors gracefully and returns to normal state', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      mockInvoke
        .mockResolvedValueOnce('/path/to/samples')
        .mockRejectedValueOnce(new Error('Import failed'));

      render(<ImportSamplesButton {...createDefaultProps()} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      // Wait for both calls to complete
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(2);
      });

      // Wait for button to return to normal state
      await waitFor(() => {
        const button = screen.getByTestId('import-samples-button') as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        expect(screen.getByText('Import')).toBeTruthy();
      });

      consoleSpy.mockRestore();
    });

    it('does not call onImportComplete when import throws', async () => {
      const onImportComplete = jest.fn();
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      mockInvoke
        .mockResolvedValueOnce('/path/to/samples')
        .mockRejectedValueOnce(new Error('Import failed'));

      render(<ImportSamplesButton {...createDefaultProps({ onImportComplete })} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('import-samples-button'));
      });

      // Wait for both calls to complete
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(2);
      });

      // Wait a bit for any potential callbacks
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(onImportComplete).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });
  });
});
