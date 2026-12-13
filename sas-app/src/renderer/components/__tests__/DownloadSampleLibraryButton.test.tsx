/**
 * Tests for DownloadSampleLibraryButton Component
 *
 * Tests for the compact download button that appears in the samples accordion
 * header when the sample library is empty.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { DownloadSampleLibraryButton } from '../DownloadSampleLibraryButton';

// Mock the electronAPI
const mockStartDownload = jest.fn();
const mockOnProgress = jest.fn();

const mockElectronAPI = {
  samplePack: {
    startDownload: mockStartDownload,
    onProgress: mockOnProgress,
  },
};

// Setup window.electronAPI mock
Object.defineProperty(window, 'electronAPI', {
  value: mockElectronAPI,
  writable: true,
});

beforeEach(() => {
  jest.clearAllMocks();
  // Default to returning a cleanup function
  mockOnProgress.mockReturnValue(() => {});
});

describe('DownloadSampleLibraryButton', () => {
  describe('initial render', () => {
    it('should render download button in idle state', () => {
      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      expect(button).toBeTruthy();
      expect(button.textContent).toBe('Download');
    });

    it('should not be disabled initially', () => {
      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
    });

    it('should have correct title attribute', () => {
      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      expect(button.getAttribute('title')).toBe('Download the Signals & Sorcery Studio sample library');
    });
  });

  describe('click handler', () => {
    it('should call startDownload when clicked', async () => {
      mockStartDownload.mockResolvedValue({ success: true, samplesImported: 50 });

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      await waitFor(() => {
        expect(mockStartDownload).toHaveBeenCalledWith('sas-sample-library');
      });
    });

    it('should not call startDownload when already downloading', async () => {
      mockStartDownload.mockImplementation(() => new Promise(() => {})); // Never resolves

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button') as HTMLButtonElement;

      // First click
      fireEvent.click(button);

      // Wait for state to update
      await waitFor(() => {
        expect(button.disabled).toBe(true);
      });

      // Second click should do nothing
      fireEvent.click(button);

      expect(mockStartDownload).toHaveBeenCalledTimes(1);
    });
  });

  describe('progress display', () => {
    it('should show progress percentage during download', async () => {
      let progressCallback: ((progress: { status: string; progress: number }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockImplementation(() => new Promise(() => {}));

      render(<DownloadSampleLibraryButton />);

      // Start download
      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      // Simulate progress update
      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'downloading', progress: 50 });
        }
      });

      await waitFor(() => {
        expect(button.textContent).toBe('50%');
      });
    });

    it('should show extracting state', async () => {
      let progressCallback: ((progress: { status: string; progress: number }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockImplementation(() => new Promise(() => {}));

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'mounting', progress: 75 });
        }
      });

      await waitFor(() => {
        expect(button.textContent).toBe('Extracting...');
      });
    });

    it('should show importing state', async () => {
      let progressCallback: ((progress: { status: string; progress: number }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockImplementation(() => new Promise(() => {}));

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'importing', progress: 90 });
        }
      });

      await waitFor(() => {
        expect(button.textContent).toBe('Importing...');
      });
    });
  });

  describe('completion', () => {
    it('should show done state on completion', async () => {
      let progressCallback: ((progress: { status: string; progress: number }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockResolvedValue({ success: true, samplesImported: 50 });

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'complete', progress: 100 });
        }
      });

      await waitFor(() => {
        expect(button.textContent).toBe('Done!');
      });
    });

    it('should call onDownloadComplete callback when finished', async () => {
      const onDownloadComplete = jest.fn();
      let progressCallback: ((progress: { status: string; progress: number }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockResolvedValue({ success: true, samplesImported: 50 });

      render(<DownloadSampleLibraryButton onDownloadComplete={onDownloadComplete} />);

      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'complete', progress: 100 });
        }
      });

      await waitFor(() => {
        expect(onDownloadComplete).toHaveBeenCalled();
      }, { timeout: 1000 });
    });
  });

  describe('error handling', () => {
    it('should show retry button on error', async () => {
      let progressCallback: ((progress: { status: string; progress: number; error?: string }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockResolvedValue({ success: false, error: 'Network error' });

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');
      fireEvent.click(button);

      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'error', progress: 0, error: 'Network error' });
        }
      });

      await waitFor(() => {
        expect(button.textContent).toBe('Retry');
      });
    });

    it('should allow retry after error', async () => {
      let progressCallback: ((progress: { status: string; progress: number; error?: string }) => void) | null = null;
      mockOnProgress.mockImplementation((callback) => {
        progressCallback = callback;
        return () => {};
      });
      mockStartDownload.mockResolvedValueOnce({ success: false, error: 'Network error' });
      mockStartDownload.mockResolvedValueOnce({ success: true, samplesImported: 50 });

      render(<DownloadSampleLibraryButton />);

      const button = screen.getByTestId('download-sample-library-button');

      // First attempt
      fireEvent.click(button);
      await act(async () => {
        if (progressCallback) {
          progressCallback({ status: 'error', progress: 0, error: 'Network error' });
        }
      });

      await waitFor(() => {
        expect(button.textContent).toBe('Retry');
      });

      // Retry - this first resets state to idle via handleRetry
      await act(async () => {
        fireEvent.click(button);
      });

      // Now button should be in idle state showing "Download" and we can click again
      await waitFor(() => {
        expect(button.textContent).toBe('Download');
      });

      // Second click actually starts the download
      await act(async () => {
        fireEvent.click(button);
      });

      await waitFor(() => {
        expect(mockStartDownload).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('cleanup', () => {
    it('should unsubscribe from progress updates on unmount', () => {
      const unsubscribe = jest.fn();
      mockOnProgress.mockReturnValue(unsubscribe);

      const { unmount } = render(<DownloadSampleLibraryButton />);

      unmount();

      expect(unsubscribe).toHaveBeenCalled();
    });
  });
});
